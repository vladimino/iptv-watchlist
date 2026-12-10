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
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-o2-'));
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
const work = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'air763-w-')), 'replica');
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

// ---- monotonicity against the saved baseline: a still-existing holder's positive revision must not disappear or decrease ----
{
  const copy = copyWorld('regress');
  const holder = membership[TA(600)];
  exec(copy, `DELETE FROM canonical_revision WHERE kind='person' AND id='${holder}';`);
  const gone = await stop(run(d1Standin(copy)), 'baseline_revision_regressed');
  assert.equal(gone.details.sample[0].id, holder); assert.equal(gone.details.sample[0].current, 0);
  const raised = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-raised-'));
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
  // an irrelevant Film update during the grounding, and a Film revision that appears for a Film that never had one: both pass
  const copy = filmWorld('film-irrelevant-ground');
  const live = firstRecursive(copy, () => exec(copy, `UPDATE film SET updated_at='2026-12-09T00:00:01.000Z' WHERE id='film:tmdb:2'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',1,'${AT}');`));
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

// ---- the reusable Film proof: after the replica is gone, a retained report alone adjudicates a later Film movement (offline O3 evidence contract, no O3 here) ----
{
  const setup = `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:1','film:tmdb:1','${AT}'); INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',3,'${AT}');`;
  const base = async tag => { const copy = filmWorld(tag, setup); const report = await run(d1Standin(copy)); return {copy, report}; };
  const clone = report => JSON.parse(JSON.stringify(report));
  const judge = (copy, report) => V1.adjudicateAgainstProof({binding: d1Standin(copy), report, now});
  const bump = id => `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`;
  const {copy, report} = await base('proof');
  assert.equal(report.passed, true);
  const proof = report.filmProof;
  assert.equal(report.evidence.filmProof.sha256, proof.sha256, 'the proof is bound into the report evidence');
  assert.equal(report.evidence.filmProof.contractSha256, V1.FILM_PROJECTION_CONTRACT_SHA256);
  assert.equal(V1.evidenceSha256(report.evidence), report.evidenceSha256);
  assert.equal(Object.keys(proof.body.revisions).length, report.evidence.filmProof.filmRevisionRows);
  assert.ok(proof.body.projection['film:tmdb:1'] && proof.body.projection['film:tmdb:2'] && proof.body.projection['film:old:1'], 'incoming, outgoing and credit-only Films are keyed');
  assert.equal(JSON.stringify(proof).includes('Moved'), false); assert.equal(Object.values(proof.body.projection).every(value => /^[0-9a-f]{64}$/.test(value)), true, 'digests only, no rows');
  // nothing moved since: accepted without any movement; then a metadata-only bump (the replica no longer exists): accepted
  assert.equal((await judge(copy, report)).movedFilms, 0);
  exec(copy, `UPDATE film SET updated_at='2026-12-10T00:00:00.000Z' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  const accepted = await judge(copy, report);
  assert.equal(accepted.accepted, true); assert.equal(accepted.movedFilms, 1);
  // a revision that merely appears for a Film that never had one and an increase of an existing one are also fine
  exec(copy, `${bump('film:tmdb:2')} UPDATE film SET updated_at='2026-12-10T00:00:01.000Z' WHERE id='film:tmdb:2';`);
  assert.equal((await judge(copy, report)).movedFilms, 2);
  // relevant changes (same-count UPDATEs) are rejected: identity, trust/conflict, outgoing redirect, incoming redirect, both credit tables
  const rejects = async (tag, statements, reason = 'film_proof_projection_changed') => {
    const {copy: c, report: r} = await base(tag); exec(c, statements);
    const error = await stop2(judge(c, r), reason); return error;
  };
  const stop2 = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details)); return error; } assert.fail('expected ' + reason); };
  await rejects('proof-identity', `UPDATE film SET canonical_identity='tmdb:80' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-trust', `UPDATE film_external_id SET trusted=0,conflicting=1 WHERE film_id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-redirect-out', `UPDATE film_redirect SET from_id='film:old:2' WHERE from_id='film:old:1'; ${bump('film:old:1')}`);
  await rejects('proof-redirect-in', `UPDATE film_redirect SET to_film_id='film:tmdb:2' WHERE from_id='film:old:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-credit', `UPDATE film_person_credit SET ordinal=9 WHERE film_id='film:tmdb:1' AND person_id='${TA(190)}' AND role='actor'; ${bump('film:tmdb:1')}`);
  await rejects('proof-credit-record', `UPDATE film_person_credit_record SET observed_at='2026-12-10T00:00:00.000Z' WHERE film_id='film:tmdb:1' AND role='director'; ${bump('film:tmdb:1')}`);
  // revision presence: a decrease or a disappearance of a proven revision is rejected; counts/markers/Person movement is a different refusal
  await rejects('proof-regress', `UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:tmdb:2';`, 'film_proof_revision_regressed');
  await rejects('proof-vanish', `DELETE FROM canonical_revision WHERE kind='film' AND id='film:tmdb:2';`, 'film_proof_revision_regressed');
  await rejects('proof-admit', `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:9',1,'tmdb:9','${AT}'); ${bump('film:tmdb:9')}`, 'film_proof_state_moved');
  await rejects('proof-person', `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`, 'film_proof_state_moved');
  await rejects('proof-marker', `UPDATE owner_review_authority SET writes='held' WHERE id=1;`, 'film_proof_state_moved');
  // a Film that appears with a revision and a projection (unknown to the proof) cannot pass as irrelevant; a racing movement during the recheck is refused
  {
    const {copy: c, report: r} = await base('proof-race'); let raced = false;
    exec(c, `UPDATE film SET updated_at='2026-12-10T00:00:02.000Z' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
    const live = d1Standin(c, {onQuery: text => { if (!raced && /^SELECT id,canonical_identity FROM film WHERE \(id IN/.test(text)) { raced = true; exec(c, bump('film:tmdb:1')); } }});
    await stop2(V1.adjudicateAgainstProof({binding: live, report: r, now}), 'film_proof_moved_during_recheck');
    assert.equal(raced, true);
  }
  // a NON-passing V1 (a real run with zero witnesses: the live grounding is not complete) is never eligible: no proof is carried, the evidence says so, and the adjudicator refuses
  // from the report alone - zero reads - for it, for a missing or false verdict and for a flipped outer verdict over unchanged evidence
  {
    const copyN = filmWorld('proof-nonpassing', setup);
    const nonpassing = await run(d1Standin(copyN), {witnessesPerClass: 0});
    assert.equal(nonpassing.passed, false); assert.equal(nonpassing.evidence.eligibility.v1Passed, false); assert.equal(nonpassing.evidence.filmProof, null);
    assert.equal('filmProof' in nonpassing, false, 'a failed or diagnostic run carries no reusable proof');
    let reads = 0;
    const counting = c => d1Standin(c, {onQuery: () => { reads++; }});
    const refuse = async (r, reason) => { reads = 0; await stop2(V1.adjudicateAgainstProof({binding: counting(copyN), report: r, now}), reason); assert.equal(reads, 0, reason + ' is decided before any read'); };
    await refuse(nonpassing, 'film_proof_ineligible');
    await refuse({...clone(nonpassing), passed: true}, 'film_proof_ineligible');                 // flipped outer verdict, evidence unchanged
    await refuse({...clone(report), passed: false}, 'film_proof_ineligible');                    // a passing report whose outer verdict was flipped
    { const r = clone(report); delete r.passed; await refuse(r, 'film_proof_ineligible'); }      // missing verdict
    { const r = clone(report); delete r.evidence.eligibility; await refuse(r, 'film_proof_ineligible'); }
    { const r = clone(nonpassing); r.passed = true; r.evidence.eligibility.v1Passed = true; await refuse(r, 'film_proof_ineligible'); }   // flipped inside the evidence too: the evidence still says the grounding was incomplete
    { const r = clone(report); r.evidence.eligibility.groundingComplete = false; await refuse(r, 'film_proof_ineligible'); }
    // and a passing report is still accepted after all the refusals
    assert.equal((await judge(copy, report)).accepted, true);
  }
  // missing / tampered / contract-mismatched proof or evidence
  await stop2(judge(copy, {...clone(report), filmProof: undefined}), 'film_proof_missing');
  { const t = clone(report); t.filmProof.body.projection['film:tmdb:1'] = 'f'.repeat(64); await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.filmProof.body.revisions['film:tmdb:2'] = 99; await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.evidence.filmProof.sha256 = '0'.repeat(64); await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.evidence.schema.objects = 1; await stop2(judge(copy, t), 'film_proof_tampered'); }
  {
    const t = clone(report); t.filmProof.body.contractSha256 = '1'.repeat(64); t.filmProof.sha256 = V1.filmProofDigest(t.filmProof.body);
    t.evidence.filmProof = {...t.evidence.filmProof, sha256: t.filmProof.sha256, contractSha256: t.filmProof.body.contractSha256}; t.evidenceSha256 = V1.evidenceSha256(t.evidence);
    await stop2(judge(copy, t), 'film_proof_contract_mismatch');
  }
}

{
  const copy = copyWorld('move-redirect'); let moved = false;
  const live = d1Standin(copy, {onQuery: text => { if (!moved && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { moved = true; exec(copy, `UPDATE owner_review_authority SET writes='held' WHERE id=1;`); } }});
  const error = await stop(run(live), 'snapshot_moved_during_capture');
  assert.equal(error.details.markersMoved, true, 'an authority/owner marker movement is a stop');
}
{
  // a Person that moves during the live grounding: its closure is refreshed, ONLY the witnesses that depend on it are grounded again, the rest keep their result
  const copy = copyWorld('move-ground');
  const live = firstRecursive(copy, () => exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';`));
  const baseline = await run(d1Standin(copyWorld('move-ground-ref')));
  const result = await run(live);
  assert.equal(result.passed, true);
  const log = result.evidence.fences.reconcile;
  assert.equal(log.afterGrounding.find(item => item.round === 1).movedPersons, 1);
  assert.equal(log.regroundingPasses, 1);
  const second = log.groundingPasses[1];
  assert.equal(second.retained, second.calls, 'a revision bump that changes no answer keeps every successful observation: ' + JSON.stringify(log.groundingPasses));
  assert.equal(second.liveStatements, 0);
  assert.equal(result.evidence.grounding.retainedCalls, second.calls);
  assert.equal(result.evidence.grounding.attempted, baseline.evidence.grounding.attempted, 'the final grounding covers the same witnesses as an undisturbed run');
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted);
}

{
  // a movement that DOES change an answer: only the calls whose complete local answer changed are observed live again, the rest are retained
  const copy = copyWorld('move-ground-data');
  const live = firstRecursive(copy, () => { const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); });
  const result = await run(live);
  const log = result.evidence.fences.reconcile;
  const second = log.groundingPasses[1];
  assert.ok(second.retained >= 1 && second.retained < second.calls, JSON.stringify(log.groundingPasses));
  assert.ok(second.liveStatements > 0);
  assert.equal(result.evidence.grounding.finalCalls, result.evidence.grounding.attempted);
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted, 'every call of the final contract has a successful observation');
}
{
  // (P1.2a) reuse is bound to the exact normalized call arguments: the same complete answer under a different limit is NOT retained
  const copy = copyWorld('w-args');
  const witness = {class: 'multi_page_aliases', id: TA(190)};
  const db = () => d1Standin(copy);
  const first = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 1}]])});
  assert.equal(first.failures.length, 0, JSON.stringify(first.failures));
  const prior = new Map(first.records.map(record => [record.key, record]));
  const same = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 1}]]), prior, pass: 2});
  assert.equal(same.observed.retained, same.observed.attempted, 'identical arguments and answer: retained');
  const limits = V1.groundingCalls(witness, {films: 1, aliases: 1}).map(call => call.args.limit).filter(Boolean);
  const wider = V1.groundingCalls(witness, {films: 1, aliases: 9}).map(call => call.args.limit).filter(Boolean);
  assert.notDeepEqual(limits, wider, 'the fixture really changes a limit');
  const changed = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 9}]]), prior, pass: 2});
  assert.ok(changed.observed.retained < changed.observed.attempted, 'a changed limit is a different call: observed live again');
  assert.ok(changed.records.every(record => record.argsDigest && record.pass), 'every record carries its normalized argument identity and originating pass');
}
{
  // (P1.2a) a failure observed in an earlier pass whose call left the cohort is still accounted (sanitized), and the terminal evidence carries the record digest and cumulative live work
  const copy = copyWorld('move-ground-data-ev');
  const live = firstRecursive(copy, () => { const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); });
  const result = await run(live);
  const g = result.evidence.grounding;
  assert.equal(g.records.count, g.records.items.length);
  assert.equal(g.records.sha256.length, 64);
  assert.ok(g.records.items.some(item => item.pass === 2 && !item.retained) && g.records.items.some(item => item.pass === 1 && item.retained), 'originating pass is kept for retained records');
  assert.equal(g.cumulative.livePassesRun, 2);
  assert.ok(g.cumulative.liveCallsAttempted > 0 && g.cumulative.readerRetries >= g.readerRetries);
  assert.ok(!JSON.stringify(g.records).includes('Renamed Eastwood'), 'digests only, no raw answers');
}
{
  // (P1.3a) the envelope is enforced at the binding: mid-refresh (during capture follow) and mid-regrounding, no statement is sent beyond it
  const mk = (tag, budget) => {
    const copy = copyWorld(tag); let sent = 0, done = false;
    const live = d1Standin(copy, {onQuery: text => { sent++; if (!done && /^\s*WITH RECURSIVE/i.test(text)) { done = true; const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); } }});
    return {live, sent: () => sent, budget};
  };
  const ref = mk('w-env-ref', 100000);
  const done = await run(ref.live, {reconcileBudget: 100000});
  const followed = done.evidence.fences.reconcile.statementsFollowing;
  assert.ok(followed > 6, 'the fixture follows a movement with several statements: ' + followed);
  for (const limit of [2, followed - 1]) {
    const probe = mk('w-env-' + limit, limit);
    const error = await stop(run(probe.live, {reconcileBudget: limit}), 'reconcile_budget_exhausted');
    assert.equal(error.details.enforcedAt, 'binding');
    assert.ok(error.details.statements <= error.details.limit, 'never beyond the envelope: ' + JSON.stringify(error.details));
    const before = probe.sent();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(probe.sent(), before, 'no statement is sent after the stop');
    assert.ok(!('writes' in error.details) || error.details.writes === 0);
  }
}
// ---- REAL writers moving the data during the capture: followed through their real bump paths (not artificial counter edits) ----
{
  const during = async (tag, effect) => {
    const copy = copyWorld(tag); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; return effect(copy); } }});
    const result = await run(live);
    assert.equal(fired, true, tag);
    return result;
  };
  const envOf = copy => ({DB: d1Standin(copy)});
  const revOf = (copy, id) => sql(copy, `SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'`)[0]?.revision ?? 0;
  const first = result => result.evidence.fences.reconcile.afterCapture[0];
  // splitPerson (a real membership writer: creates a Person row the O2 seed gate does not know). The replica FOLLOWS the split (holder, created Person, membership, redirects); the unchanged
  // O2 seed-completeness gate then judges the followed state and stops the run with its own reason (not a movement stop) - the gate is not weakened by the delta path.
  {
    const holder = membership[TA(190)];
    const copy = copyWorld('w-split'); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; return Members.splitPerson(envOf(copy), {splitId: 'v1:split', personId: holder, expectedRevision: revOf(copy, holder), separate: [TA(190), TD(190)], at: AT}); } }});
    const error = await stop(run(live), 'seed_incomplete');
    assert.equal(fired, true);
    assert.ok(error.stopEvidence.reconcile.AfterCapture[0].movedPersons >= 2, 'the split moved the holder and the Person it created: ' + JSON.stringify(error.stopEvidence.reconcile));
  }
  // a merge-shaped movement (records re-parented, credits re-pointed, a redirect added, both Person revisions bumped, a key claim moved). Simulated with direct statements: the world has no pair of Persons a
  // real mergePersons would accept (it needs same-key evidence); the real writer's bump path is covered by the split and state writers around it.
  {
    const one = membership[TA(600)], two = membership[TA(601)];
    const result = await during('w-merge', copy => {
      const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('person_record','film_person_credit_record','person_redirect','person_key_claim','person')");
      exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `
        UPDATE person_record SET person_id='${one}' WHERE person_id='${two}';
        UPDATE film_person_credit_record SET person_id='${one}' WHERE person_id='${two}';
        UPDATE person_key_claim SET person_id='${one}' WHERE person_id='${two}';
        INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('${two}','${one}','${AT}');
        INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${one}',1,'${AT}'),('person','${two}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;
        ` + triggers.map(row => row.sql + ';').join('\n'));
    });
    assert.ok(first(result).movedPersons >= 2, JSON.stringify(first(result)));
    assert.ok(first(result).refreshed.rows.person_redirect >= 1 && first(result).refreshed.rows.person_record >= 2, 'both holders, their records and the old/new redirect endpoints were re-read: ' + JSON.stringify(first(result).refreshed));
  }
  // mutateFilm (film kind: a Film-only writer, no Person revision at all)
  {
    const result = await during('w-film', copy => mutateFilm(envOf(copy), {id: 'film:tmdb:1', expectedRevision: 0, at: AT, film: {contractVersion: 1, originalTitle: 'Moved', externalIds: [{scheme: 'tmdb', value: '1', trusted: true}]}}));
    assert.equal(first(result).movedFilms, 1, 'a real Film writer moves only the film fence: ' + JSON.stringify(first(result)));
    assert.equal(first(result).movedPersons, 0);
  }
  // metadata-only real Film writer: followed, the run still passes
  {
    const copy = filmWorld('w-film-meta', `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0);`);
    const {live, fired} = duringCapture(copy, c => mutateFilm(envOf(c), {id: 'film:tmdb:1', expectedRevision: 0, at: AT, film: {contractVersion: 1, originalTitle: 'Retitled', externalIds: [{scheme: 'tmdb', value: '1', trusted: true}]}}), true);
    const result = await run(live);
    assert.equal(fired(), true);
    assert.equal(sql(copy, "SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:1'")[0]?.revision ?? 0, 1, 'the real writer committed before the run finished');
    assert.equal(result.passed, true);
    assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedFilms, 1);
  }
  // recordPersonState (localization of a Person)
  {
    const id = TA(600);
    const result = await during('w-state', copy => recordPersonState(envOf(copy), {id, expectedRevision: revOf(copy, id), at: AT, requestId: 'v1-r', person: {identity: {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'tmdb', sourceVersion: 'x', provenance: {scope: 'role'}, nextAction: 'stop'}, localization: {dimension: 'localization', status: 'provisional', updatedAt: AT, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Новое'}, value: 'Новое', nextAction: 'keep_provisional'}}}));
    assert.ok(first(result).movedPersons >= 1, JSON.stringify(first(result)));
  }
}
// ---- GENUINE failures still stop, with their own reasons (never a false PASS) ----
{
  // a write path with NO revision bump (the O2 seed statements) that lands AFTER its table was captured: the live count moves, no revision explains it, the replica does not hold it
  const copy = copyWorld('w-nobump'); let fired = false;
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, "DELETE FROM person_key_claim WHERE rowid=(SELECT MIN(rowid) FROM person_key_claim);"); } }});
  const error = await stop(run(live), 'unexplained_count_movement');
  assert.deepEqual(Object.keys(error.details.tables), ['person_key_claim']);
}
{
  // a bump-less row next to a legitimately moved Person: the closure refresh cannot explain the extra row, the converged row counts disagree
  const copy = copyWorld('w-count-mismatch'); let fired = false;
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}'; DELETE FROM person_key_claim WHERE rowid=(SELECT MIN(rowid) FROM person_key_claim WHERE person_id<>'${TA(600)}');`); } }});
  const error = await stop(run(live), 'reconcile_count_mismatch');
  assert.ok(error.details.tables.person_key_claim, JSON.stringify(error.details));
}
{
  // continuous movement that never settles exhausts the finite envelope and says so (its own reason: not an integrity finding, not "no progress")
  const copy = copyWorld('w-never'); let n = 0;
  const live = d1Standin(copy, {onQuery: text => { if (/^SELECT kind,id,revision FROM canonical_revision/.test(text) && n++ >= 1) exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`); }});
  const error = await stop(run(live, {reconcileBudget: 250}), 'reconcile_budget_exhausted');
  assert.ok(error.details.statements <= error.details.limit && error.details.limit === 250, JSON.stringify(error.details).slice(0, 300));
}

{
  // sustained admissions: a new Film admitted on EVERY one of the first four fence reads, with an id that sorts BEFORE every captured row (a keyset scan that already passed it never sees it).
  // The delta path follows each; the run converges when the writes stop. Progress is measured, not promised.
  const copy = copyWorld('w-sustained'); let n = 0, fences = 0;
  const live = d1Standin(copy, {onQuery: text => { n++; if (/^SELECT kind,id,revision FROM canonical_revision/.test(text) && fences++ < 6) { const id = 'film:000:' + fences; exec(copy, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${id}',1,'tmdb:${900 + fences}','${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${AT}');`); } }});
  const result = await run(live);
  const rounds = result.evidence.fences.reconcile.afterCapture.concat(result.evidence.fences.reconcile.afterGrounding);
  assert.ok(rounds.filter(item => item.movedFilms === 1).length >= 5, 'the first insert lands in the opening fence itself, the rest are followed: ' + JSON.stringify(rounds.map(item => item.movedFilms)));
  assert.ok(sql(copy, "SELECT COUNT(*) AS n FROM film WHERE id LIKE 'film:000:%'")[0].n === 6);
  assert.ok(rounds.every(item => item.repeatedFromPreviousRound === 0), 'six DISJOINT equal-size arrivals: new work each round, never classified as stalled');
  assert.equal(result.evidence.snapshot.digest !== undefined, true);
}
{
  // measured cost: following one moved Person re-reads a closure, a restart would re-read the capture again
  const count = async effect => { const copy = copyWorld('w-cost'); let n = 0, fired = false; const live = d1Standin(copy, {onQuery: text => { n++; if (effect && !fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, effect); } }}); await run(live, {reconcileBudget: null}); return n; };
  const quiet = await count(null);
  const moved = await count(`UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`);
  assert.ok(moved - quiet > 0 && moved - quiet < quiet / 3, `scoped refresh ${moved - quiet} statements vs ${quiet} for the whole run (a restart costs at least the capture again)`);
}
{
  // a key claim that changes owner after its table was captured: both holders move, the claim is re-read by key (the replica row of the old owner is replaced, not left stale)
  const copy = copyWorld('w-claim-moves'); let fired = false;
  const [claim] = sql(copy, "SELECT scheme,value,person_id FROM person_key_claim WHERE person_id<>'" + TA(600) + "' LIMIT 1");
  assert.ok(claim, 'the world has a claim');
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_key_claim SET person_id='${TA(600)}' WHERE scheme='${claim.scheme}' AND value='${claim.value}'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${claim.person_id}',1,'${AT}'),('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;` + triggers.map(row => row.sql + ';').join('\n')); } }});
  const result = await run(live);
  assert.equal(fired, true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedPersons >= 1, true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].refreshed.rows.person_key_claim >= 1, true);
}

// ---- the review's completeness cases: the final replica must equal an INDEPENDENT live projection (per-table rows and digests), not only the rounds or the counts ----
const bypass = (copy, tables, body) => { const triggers = sql(copy, `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN (${tables.map(name => `'${name}'`).join(',')})`); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + '\n' + body + '\n' + triggers.map(row => row.sql + ';').join('\n')); };
const lateHook = (copy, effect) => { let fired = false; return {live: d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; effect(); } }}), fired: () => fired}; };
const replicaEqualsLive = async (copy, workDir) => {
  const replicaDb = d1Standin(path.join(workDir, 'replica.sqlite')), liveDb = d1Standin(copy);
  for (const spec of V1.EXTRACT_TABLES) {
    const a = await V1.extractTable(replicaDb, spec, () => {}), b = await V1.extractTable(liveDb, spec, () => {});
    assert.deepEqual(a, b, 'the terminal replica equals the independent live projection of ' + spec.name);
  }
};
const keepRun = async (live, extra = {}) => { const workDir = work(); const result = await run(live, {keepReplica: true, workDir, ...extra}); return {result, workDir}; };
{
  // (P1.1) a competing evidence record arrives for B: the bridge claim of the UNCHANGED holder X disappears and B gains a claim for another key (balanced counts); only B bumps
  const copy = copyWorld('w-key-closure');
  const {live, fired} = lateHook(copy, () => bypass(copy, ['person_record_external_id', 'person_key_claim'], `
    INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES
      ('${TA(600)}','${TA(600)}','wikidata','Q43203',1,0,'tmdb','external_ids','${AT}'),('${TA(600)}','${TA(600)}','imdb_nm','nm0000600',1,0,'tmdb','external_ids','${AT}');
    DELETE FROM person_key_claim WHERE scheme='wikidata' AND value='Q43203';
    INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('imdb_nm','nm0000600','${TA(600)}',1);
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  assert.equal(fired(), true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedPersons, 1, 'only B moved; the old holder did not');
  assert.ok(result.evidence.fences.reconcile.afterCapture[0].refreshed.keys >= 2);
  await replicaEqualsLive(copy, workDir);
}
{
  // (P1.1) a scope that crosses a page: 2,100 alias rows of one Person are read in pages, not in one unbounded result
  const copy = copyWorld('w-paged');
  const {live, fired} = lateHook(copy, () => bypass(copy, ['person_alias'], `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100) INSERT INTO person_alias (person_id,kind,value,provenance_json) SELECT '${TA(600)}','name','Alias '||i,'{"source":"legacy"}' FROM n;
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  assert.equal(fired(), true);
  assert.ok(result.evidence.fences.reconcile.afterCapture[0].refreshed.rows.person_alias >= 2100);
  await replicaEqualsLive(copy, workDir);
}
{
  // the paged reader refuses what a provider-shaped response must never be: a page above the page size, or a cursor that does not advance
  const spec = V1.EXTRACT_TABLES.find(item => item.name === 'person_alias');
  const row = i => ({person_id: 'p', kind: 'name', value: 'v' + i});
  const fake = pages => { let at = 0; return {prepare: () => ({bind: () => ({all: async () => ({results: pages[Math.min(at++, pages.length - 1)]})})})}; };
  assert.equal((await V1.pagedRows(fake([[row(1)]]), spec, 'person_id IN (SELECT value FROM json_each(?))', ['[]'])).length, 1);
  await stop(V1.pagedRows(fake([Array.from({length: V1.PAGE_SIZE + 1}, (_, i) => row(i))]), spec, 'x', []), 'unknown_state');
  const full = Array.from({length: V1.PAGE_SIZE}, () => row(1));
  await stop(V1.pagedRows(fake([full, full]), spec, 'x', []), 'unknown_state');
  const two = await V1.pagedRows(fake([Array.from({length: V1.PAGE_SIZE}, (_, i) => row(i)), [row(99999)]]), spec, 'x', []);
  assert.equal(two.length, V1.PAGE_SIZE + 1, 'a second page is read');
}
{
  // (P1.2) a competing trusted key for B changes the reader output of the UNCHANGED holder of the same key: the stale retained observations are not reused
  const copy = copyWorld('w-competing');
  const live = firstRecursive(copy, () => bypass(copy, ['person_record_external_id', 'person_key_claim'], `
    INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${TA(600)}','${TA(600)}','imdb_nm','nm0000999',1,0,'tmdb','external_ids','${AT}');
    DELETE FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000999';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  const second = result.evidence.fences.reconcile.groundingPasses[1];
  assert.ok(second.retained < second.calls && second.liveStatements > 0, JSON.stringify(result.evidence.fences.reconcile.groundingPasses));
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted);
  await replicaEqualsLive(copy, workDir);
}
{
  // (P1.2) a whole-table-only change (a bump-less small table; no revision moves) still re-derives and re-judges the grounding
  const copy = copyWorld('w-whole-only');
  const live = firstRecursive(copy, () => bypass(copy, ['person_localization_source'], `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${TA(600)}','wikidata','Same Name','v1','{}','r1','2026-12-10T00:00:00.000Z','${AT}');`));
  const {result, workDir} = await keepRun(live);
  const log = result.evidence.fences.reconcile;
  assert.equal(log.afterGrounding[0].movedPersons + log.afterGrounding[0].movedFilms, 0);
  assert.deepEqual(log.afterGrounding[0].wholeTablesReplaced, ['person_localization_source']);
  assert.equal(log.regroundingPasses, 1);
  await replicaEqualsLive(copy, workDir);
}
{
  // terminal evidence describes the terminal replica, the initial capture is kept apart
  const copy = copyWorld('w-terminal');
  const {live} = lateHook(copy, () => bypass(copy, ['person_alias'], `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${TA(600)}','name','Late alias','{"source":"legacy"}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result} = await keepRun(live);
  const e = result.evidence;
  assert.equal(e.tables.person_alias.rows, e.captureManifest.person_alias.rows + 1);
  assert.notEqual(e.tables.person_alias.sha256, e.captureManifest.person_alias.sha256);
  assert.match(e.consistency?.guarantee ?? result.consistency.guarantee, /baseline \+ causal delta/);
}

// ---- an O2-style world WITHOUT any revision prefill: most Persons have no row (sparse), merged ones got revision 1 from the writers ----
{
  const sFile = reconciledWorld(false), sDb = d1Standin(sFile), sState = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-sparse-'));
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
    'letterboxd-lid-attach.js': {tables: ['film', 'film_external_id'], guard: 'revision'},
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-out-')), target = path.join(out, 'v1', 'report.json');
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-stop-')), target = path.join(out, 'stop.json'), workDir = work();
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
// ---- grounding diagnostics (AIR-763 second live V1): a failure says WHY, side by side, without raw provider text ----
{
  const ok = value => ({ok: value}), bad = (code, extra = {}) => { const e = Object.assign(new Error(code), {code}, extra); return e; };
  const side = answers => ({answers, finished: true, stalled: false, errored: answers.some(a => a.error !== undefined), observed: !answers.some(a => a.error !== undefined)});
  const sideOf = async fns => V1.runCall({name: 'x', paged: false, run: async (env, cursor) => fns.shift()()}, {}, {retry: false});
  const page = (films, extra = {}) => ({found: true, complete: true, nextCursor: null, films, ...extra});
  const f = (filmId, roles = ['director']) => ({filmId, roles});
  // an error on ONE side is named as such (it used to be an opaque digest mismatch)
  const errored = await sideOf([async () => { throw bad('film_person_unavailable', {cause: Object.assign(new Error('D1 request failed with HTTP 400 secret-token-xyz'), {kind: 'request', details: {status: 400}})}); }]);
  const fine = await sideOf([async () => page([f('a')])]);
  const diagLive = V1.mismatchDiagnosis(errored, fine);
  assert.equal(diagLive.kind, 'error_live_only');
  assert.equal(diagLive.live.state, 'error'); assert.equal(diagLive.replica.state, 'complete');
  assert.deepEqual({code: diagLive.live.errors[0].code, status: diagLive.live.errors[0].status, kind: diagLive.live.errors[0].kind}, {code: 'film_person_unavailable', status: 400, kind: 'request'});
  assert.equal(V1.mismatchDiagnosis(fine, errored).kind, 'error_replica_only');
  assert.equal(V1.mismatchDiagnosis(errored, errored).kind, 'error_both_sides');
  assert.equal(JSON.stringify(diagLive).includes('secret-token-xyz'), false, 'no provider text in a diagnosis');
  // successful but unequal answers are told apart
  const kind = async (a, b) => V1.mismatchDiagnosis(await sideOf([async () => a]), await sideOf([async () => b])).kind;
  assert.equal(await kind(page([f('a'), f('b')]), page([f('b'), f('a')])), 'order');
  assert.equal(await kind(page([f('a'), f('b')]), page([f('a')])), 'row_count');
  assert.equal(await kind(page([f('a'), f('b')]), page([f('a'), f('c')])), 'row_members');
  assert.equal(await kind(page([f('a', ['director'])]), page([f('a', ['writer'])])), 'row_fields');
  assert.equal(await kind(page([f('a')], {complete: true}), page([f('a')], {complete: false})), 'header');
  assert.equal(await kind(page([f('a')], {nextCursor: 'c1'}), page([f('a')], {nextCursor: null})), 'cursor');
  const two = await V1.runCall({name: 'x', paged: true, run: async (env, cursor) => cursor ? page([f('b')]) : page([f('a')], {nextCursor: 'c1'})}, {}, {retry: false});
  assert.equal(V1.mismatchDiagnosis(two, fine).kind, 'page_count');
  const detail = V1.mismatchDiagnosis(await sideOf([async () => page([f('a'), f('b')])]), await sideOf([async () => page([f('a'), f('c')])]));
  assert.deepEqual(detail.pages[0].lists.films, {live: 2, replica: 2, onlyLive: 1, onlyReplica: 1, reason: 'row_members'}, 'counts only, never ids');
  assert.equal(JSON.stringify(detail).includes('"b"'), false);
  // the classification of provider errors: closed categories, optional absence distinguished from an unexpected HTTP error
  const cls = (message, extra = {}) => V1.classifyFailure(Object.assign(new Error(message), extra)).category;
  assert.equal(cls('no such table: person_portrait_source: SQLITE_ERROR', {kind: 'request', details: {status: 400}}), 'absent_table');
  assert.equal(cls('something else', {kind: 'request', details: {status: 400}}), 'rejected_statement');
  assert.equal(cls('x', {details: {status: 503}}), 'transient');
  assert.equal(cls('too many SQL variables'), 'statement_limit');
  assert.equal(cls('near "x": syntax error'), 'sql_syntax');
  assert.equal(cls('boom'), 'other');
  // the statement tracker: EXACT aggregates never drop; bounded failure detail is correlated to the witness ordinal, page and attempt; overflow is disclosed
  const tracker = V1.createStatementTracker({detailCap: 2});
  const db = {prepare: sql => { const stmt = {bind: (...p) => stmt, all: async () => { if (/missing/.test(sql)) throw Object.assign(new Error('no such table: missing'), {kind: 'request', details: {status: 400}}); if (/boom/.test(sql)) throw Object.assign(new Error('opaque provider text secret-token-xyz'), {kind: 'request', details: {status: 400}}); return {results: []}; }, first: async () => null}; return stmt; }};
  const wrapped = tracker.wrap(db);
  tracker.setPhase({witness: 0, class: 'former_id', call: 'readCanonicalPerson'});
  await wrapped.prepare('SELECT 1 FROM t WHERE a=?').bind('secret-value').all();
  await wrapped.prepare('SELECT 1 FROM t WHERE a=?').bind('other-value').all();
  await assert.rejects(wrapped.prepare('SELECT * FROM missing').bind().all());
  for (const [witness, page, attempt] of [[0, 0, 0], [1, 0, 0], [1, 1, 2], [2, 0, 0], [2, 0, 1]]) {
    tracker.setPhase({witness, class: 'former_id', call: 'readPersonFilmography', page, attempt});
    await assert.rejects(wrapped.prepare('SELECT boom FROM film_redirect WHERE from_id IN (' + Array(witness + 2).fill('?').join(',') + ')').bind().all());
  }
  tracker.setPhase({witness: 3, class: 'singleton', call: 'readPersonFilmography', page: 0, attempt: 0});
  await wrapped.prepare('SELECT 9 FROM late').bind().all();
  const sum = tracker.summary();
  assert.equal(sum.logicalStatements, 9);
  assert.deepEqual(sum.byOutcome, {ok: 3, 'error:absent_table:http400': 1, 'error:rejected_statement:http400': 5}, 'exact counters, independent of the detail bound');
  assert.equal(sum.failureDetail.length, 2); assert.equal(sum.failureDetailDropped, 3, 'overflow disclosed, never silent');
  assert.deepEqual(sum.failureDetail.map(item => [item.witness, item.page, item.attempt]), [[0, 0, 0], [1, 0, 0]], 'detail correlated to witness ordinal, page and attempt');
  assert.equal(sum.failureDetail.some(item => /absent/.test(item.outcome)), false, 'the expected optional absence is aggregated only');
  const text = JSON.stringify(sum);
  for (const leak of ['secret-value', 'secret-token-xyz', 'SELECT', 'other-value']) assert.equal(text.includes(leak), false, leak);
  assert.equal(V1.statementFingerprint('SELECT   1 FROM t WHERE a=?'), V1.statementFingerprint('SELECT 1 FROM t WHERE a=?'));
  assert.equal(V1.statementFingerprint('SELECT p.film_id FROM (SELECT ? AS film_id UNION ALL SELECT ? AS film_id) p'), V1.statementFingerprint('SELECT p.film_id FROM (SELECT ? AS film_id UNION ALL SELECT ? AS film_id UNION ALL SELECT ? AS film_id) p'), 'a page size does not multiply fingerprints');
  assert.equal(V1.statementFingerprint('SELECT 1 WHERE id IN (?,?)'), V1.statementFingerprint('SELECT 1 WHERE id IN (?,?,?,?)'));
}
{
  // error sanitization is an ALLOWLIST: an unknown code, kind or message never survives; the status is a valid HTTP code only
  const evil = Object.assign(new Error('provider says: secret-token-xyz'), {code: 'opaque_token_abc', kind: 'secret_kind', details: {status: 99999}});
  const info = V1.classifyFailure(evil);
  assert.deepEqual(info, {category: 'other', code: null, status: null, kind: null});
  const known = V1.classifyFailure(Object.assign(new Error('x'), {code: 'person_cursor_stale', kind: 'request', details: {status: 400}}));
  assert.deepEqual(known, {category: 'rejected_statement', code: 'person_cursor_stale', status: 400, kind: 'request'});
  const nested = V1.classifyFailure(Object.assign(new Error('film_person_unavailable'), {code: 'film_person_unavailable', cause: evil}));
  assert.equal(nested.code, 'film_person_unavailable'); assert.equal(nested.kind, null);
  const side = async error => V1.runCall({name: 'x', paged: false, run: async () => { throw error; }}, {}, {retry: false});
  const okSide = await V1.runCall({name: 'x', paged: false, run: async () => ({found: true, films: [], complete: true, nextCursor: null})}, {}, {retry: false});
  const bothSame = V1.mismatchDiagnosis(await side(evil), await side(evil));
  const unequal = V1.mismatchDiagnosis(await side(evil), await side(Object.assign(new Error('other secret-token-xyz'), {code: 'another_opaque'})));
  const oneSide = V1.mismatchDiagnosis(await side(evil), okSide);
  for (const d of [bothSame, unequal, oneSide]) { const s = JSON.stringify(d); for (const leak of ['secret-token-xyz', 'opaque_token_abc', 'secret_kind', 'another_opaque', '99999']) assert.equal(s.includes(leak), false, leak + ' in ' + s); }
  assert.equal(bothSame.kind, 'error_both_sides'); assert.equal(oneSide.live.errors[0].error, 'other');
  // the allowlist is pinned to the reader modules: every failed('code') they define is known, so a new reader code cannot silently degrade to "other"
  const defined = new Set();
  for (const file of ['src/canonical-person-reader.js', 'src/film-person-authority.js', 'src/canonical-person-key.js', 'src/domain/canonical-person-read-model.js', 'src/canonical-person-membership.js']) {
    if (!fs.existsSync(file)) continue;
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/failed\('([a-z_0-9]+)'/g)) defined.add(match[1]);
  }
  assert.deepEqual([...defined].filter(code => !V1.KNOWN_READER_CODES.includes(code)), [], 'every reader failure code is on the allowlist');
  // stalled and incomplete traversals carry their side diagnosis too
  const stalledSide = await V1.runCall({name: 'x', paged: true, run: async () => ({found: true, films: [], complete: false, nextCursor: 'same'})}, {}, {retry: false});
  assert.equal(V1.mismatchDiagnosis(stalledSide, okSide).kind, 'cursor_stalled');
  assert.equal(V1.mismatchDiagnosis(stalledSide, okSide).live.state, 'cursor_stalled');
  let n = 0;
  const endless = await V1.runCall({name: 'x', paged: true, run: async () => ({found: true, films: [], complete: false, nextCursor: 'c' + (n++)})}, {}, {retry: false});
  assert.equal(V1.mismatchDiagnosis(endless, okSide).kind, 'incomplete_traversal');
}
{
  // through the real runner and one realistic transport shape: the optional portrait table is rejected as an HTTP 400 on every readCanonicalPerson (EXPECTED, absorbed by the
  // reader, aggregated), and ONE statement of the SECOND former-id witness is rejected as an unexpected HTTP 400 (a failure). Both counts and the attribution are exact.
  const copy = copyWorld('diag-both');
  const former = JSON.parse(sqliteSync(['-json', copy, 'SELECT from_id FROM person_redirect ORDER BY from_id'], {encoding: 'utf8'}).stdout || '[]').map(row => row.from_id);
  assert.ok(former.length >= 2, 'the fixture has former ids');
  const seen = [];
  let injected = false, portraitHits = 0;
  const http400 = message => Object.assign(new Error(message), {kind: 'request', details: {status: 400}});
  const hit = d1Standin(copy, {onQuery: text => {
    if (/person_portrait_source/.test(text)) { portraitHits++; throw http400('no such table: person_portrait_source: SQLITE_ERROR'); }
    const m = /FROM person_redirect WHERE from_id='([^']+)'/.exec(text);
    if (m && former.includes(m[1]) && !seen.includes(m[1])) seen.push(m[1]);
    if (!injected && seen.length === 2 && /FROM film_redirect WHERE from_id IN \(/.test(text)) { injected = true; throw http400('D1 request failed with HTTP 400 secret-token-xyz'); }
  }});
  const out = await run(hit);
  assert.equal(injected, true);
  const stmts = out.evidence.grounding.liveStatements;
  assert.equal(stmts.byOutcome['error:absent_table:http400'], portraitHits, 'every optional portrait rejection is accounted: ' + JSON.stringify(stmts.byOutcome));
  assert.equal(portraitHits, out.liveObservation.witnessHolders, 'one optional portrait read per holder witness (readCanonicalPerson)');
  assert.equal(stmts.byOutcome['error:rejected_statement:http400'], 1);
  assert.equal(stmts.failureDetail.length, 1);
  const failure = out.liveObservation.failures.find(item => item.diagnosis);
  assert.ok(failure, JSON.stringify(out.liveObservation.failures).slice(0, 300));
  assert.equal(failure.id, seen[1], 'the failure is attributed to the SECOND former-id witness');
  assert.equal(failure.call, 'readPersonFilmography'); assert.equal(failure.class, 'former_id');
  assert.equal(failure.diagnosis.kind, 'error_live_only');
  assert.equal(failure.diagnosis.live.errors[0].category, 'rejected_statement'); assert.equal(failure.diagnosis.live.errors[0].status, 400);
  assert.deepEqual({witness: stmts.failureDetail[0].witness, class: stmts.failureDetail[0].class, call: stmts.failureDetail[0].call, page: stmts.failureDetail[0].page, attempt: stmts.failureDetail[0].attempt}, {witness: failure.witness, class: 'former_id', call: 'readPersonFilmography', page: 0, attempt: 0});
  assert.equal(out.liveObservation.failures.filter(item => item.id === seen[0]).length, 0, 'the first former-id witness is clean');
  assert.equal(out.passed, false); assert.equal(out.evidence.eligibility.groundingComplete, false);
  assert.equal(JSON.stringify(out).includes('secret-token-xyz'), false, 'no provider text anywhere in the report');
  assert.equal(out.production.writes, 0); assert.equal(out.writes, false); assert.equal(out.filmProof, undefined);
}
// ---- the scoped filmography diagnostic (AIR-763): decision-capable, offline-reviewed, read-only, bounded BEFORE it reads ----
{
  const sql = (copy, text) => JSON.parse(sqliteSync(['-json', copy, text], {encoding: 'utf8'}).stdout || '[]');
  const diagArgs = (personId, extra = {}) => ({operatorSha256: sha, tree: TREE, workDir: work(), personId, ...extra});
  const diagnose = (binding, personId, more = {}) => V1.execute('diagnose', {binding, params: diagArgs(personId), now, gitProbe, sleep: async () => {}, ...more});
  const cli = (binding, personId, deps = {}) => V1.runCanonicalPersonV1Parity({argv: ['node', 'v1', '--target', 'iptv', '--diagnose-filmography', '--operator-sha256', sha, '--tree', TREE, '--work-dir', work(), '--person-id', personId], deps: {binding, now, gitProbe, sleep: async () => {}, ...deps}});
  const holder = sql(file, 'SELECT person_id FROM film_person_credit_record ORDER BY film_id LIMIT 1')[0].person_id;
  const formerRow = sql(file, 'SELECT r.from_id AS id, r.to_person_id AS target FROM person_redirect r JOIN film_person_credit_record c ON c.person_id=r.to_person_id ORDER BY r.from_id LIMIT 1')[0];
  assert.ok(formerRow, 'the fixture has a former id whose survivor has credits');
  const former = formerRow.id;
  const phaseNames = ['discovery', 'fenceBefore', 'projectionFirst', 'fenceAfterProjection', 'live', 'projectionSecond', 'fenceAfterLive'];
  // 1. a REAL former-id chain (and a plain holder): live == replica == the independent projection; the measured statements EQUAL the envelope phase by phase; read-only; replica gone
  for (const [label, id, hops] of [['former', former, 1], ['holder', holder, 0]]) {
    const copy = copyWorld('diag-1' + label);
    const before = fs.readFileSync(copy);
    const physical = V1.createPhysicalGuard();
    const ok = await diagnose(d1Standin(copy), id, {physical});
    assert.equal(ok.verdict, 'non_reproduction', label + ': ' + ok.verdict);
    assert.equal(ok.shape.hops >= hops, true, label + ' hops ' + ok.shape.hops); if (hops) assert.ok(ok.shape.hops >= 1);
    assert.equal(ok.writes, false); assert.equal(ok.replica.deleted, true);
    assert.equal(ok.accounting.logicalStatements, ok.accounting.envelope.logicalStatements, label + ': ' + JSON.stringify(ok.accounting.byPhase) + ' vs ' + JSON.stringify(ok.accounting.envelope.phases));
    assert.deepEqual(ok.accounting.byPhase, ok.accounting.envelope.phases);
    assert.deepEqual(Object.keys(ok.accounting.byPhase), phaseNames);
    assert.ok(ok.accounting.bound >= ok.accounting.logicalStatements && ok.accounting.envelope.physicalWorstCase >= ok.accounting.envelope.logicalWorstCase);
    assert.ok(physical.state.limit >= ok.accounting.envelope.physicalWorstCase, 'the physical bound was reserved from the scoped counts');
    assert.equal(ok.accounting.physicalRequests.limit, physical.state.limit);
    assert.ok(ok.shape.creditRecords > 0 && ok.sides.live.films === ok.sides.expected.films && ok.sides.live.films === ok.sides.replica.films, JSON.stringify(ok.shape));
    assert.deepEqual([ok.comparison.liveVsExpected.onlyFirst, ok.comparison.liveVsExpected.onlySecond, ok.comparison.liveVsExpected.rolesDiffer], [0, 0, 0]);
    assert.deepEqual(ok.consumedProjection.first, ok.consumedProjection.second, 'the consumed projection is equal before and after the live call');
    assert.ok(Buffer.compare(before, fs.readFileSync(copy)) === 0, 'the database is byte-identical: the diagnostic wrote nothing');
    assert.ok(ok.limits.some(item => /historical/.test(item)), 'the limits say it does not decide the historical cause');
  }
  // 2. a live transport error on the former id: named, classified, with the replica answering
  const hit = d1Standin(copyWorld('diag-2'), {onQuery: text => { if (/^\s*WITH RECURSIVE f\(id\)/.test(text)) throw Object.assign(new Error('D1 request failed with HTTP 400 secret-token-xyz'), {kind: 'request', details: {status: 400}}); }});
  const live400 = await diagnose(hit, former);
  assert.equal(live400.verdict, 'live_transport_error'); assert.equal(live400.sides.live.state, 'error'); assert.equal(live400.sides.replica.state, 'complete');
  assert.equal(live400.comparison.mismatch.kind, 'error_live_only'); assert.equal(live400.comparison.mismatch.live.errors[0].category, 'rejected_statement');
  assert.equal(live400.diagnostics.live.error.status, 400);
  assert.equal(JSON.stringify(live400).includes('secret-token-xyz'), false);
  // 3. a live READER difference (the live statements compute something else; the captured rows and the replica do not)
  const mismatched = d1Standin(copyWorld('diag-3'), {rewrite: text => text.replace('AND film_id>?)', 'AND film_id>? AND film_id<>(SELECT MIN(film_id) FROM film_person_credit_record))').replace('AND film_id>f.id)', 'AND film_id>f.id AND film_id<>(SELECT MIN(film_id) FROM film_person_credit_record))')});
  const diverged = await diagnose(mismatched, holder);
  assert.equal(diverged.verdict, 'live_reader_mismatch'); assert.equal(diverged.comparison.answersEqual, false);
  assert.equal(diverged.comparison.replicaVsExpected.onlyFirst + diverged.comparison.replicaVsExpected.onlySecond, 0);
  assert.ok(diverged.comparison.liveVsExpected.onlySecond >= 1);
  // 4. a consumed input that changes DURING the capture, with no revision bump (a raw INSERT of a credit row after that table was read): the re-read projection differs, so STOP, never a verdict
  const copy4 = copyWorld('diag-4');
  const target4 = formerRow.target;
  const aRow = sql(copy4, "SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record WHERE person_id='" + target4.replace(/'/g, "''") + "' LIMIT 1")[0];
  let changed = false;
  const racing = d1Standin(copy4, {onQuery: text => { if (!changed && /FROM film_redirect WHERE from_id IN \(/.test(text)) { changed = true; exec(copy4, "PRAGMA foreign_keys=OFF; DROP TRIGGER IF EXISTS film_person_credit_record_guard; INSERT INTO film_person_credit_record (film_id,person_id,record_id,role,source,source_ordinal,observed_at) VALUES ('" + aRow.film_id + "','" + target4 + "','" + aRow.record_id + "','" + aRow.role + "','diag',77,'" + AT + "');"); } }});
  const stopped = await cli(racing, former);
  assert.equal(changed, true);
  assert.equal(stopped.result.reason, 'snapshot_moved_during_diagnostic'); assert.equal(stopped.result.verdict, undefined, 'a moved scope yields no verdict');
  assert.deepEqual(stopped.result.details.tables, ['creditRecords']); assert.equal(stopped.result.stopEvidence.replicaRemoved, true);
  // 4b. a covered REVISION movement after the first projection (a writer with a bump) is a stop as well
  const copy4b = copyWorld('diag-4b');
  let bumped = false;
  const racingBump = d1Standin(copy4b, {onQuery: text => { if (!bumped && /^\s*WITH RECURSIVE f\(id\)/.test(text)) { bumped = true; exec(copy4b, "INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','" + holder.replace(/'/g, "''") + "',77,'" + AT + "') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;"); } }});
  assert.equal((await cli(racingBump, holder)).result.reason, 'snapshot_moved_during_diagnostic');
  // 5. a redirect CYCLE and a TRUNCATED chain are refused before anything else is read from the scope
  const copy5 = copyWorld('diag-5');
  const ids = Array.from({length: 11}, (_, i) => 'person:actor/chain' + i);
  const triggers = sql(copy5, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_redirect'");
  exec(copy5, "PRAGMA foreign_keys=OFF;\n" + triggers.map(row => 'DROP TRIGGER ' + row.name + ';').join('\n') + "\n" +
    "INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:actor/cycleA','person:actor/cycleB','" + AT + "'),('person:actor/cycleB','person:actor/cycleA','" + AT + "'),\n" + ids.slice(0, 10).map((id, i) => "('" + id + "','" + ids[i + 1] + "','" + AT + "')").join(',') + ';\n' + triggers.map(row => row.sql + ';').join('\n'));
  for (const [id, reason] of [['person:actor/cycleA', 'cycle'], ['person:actor/chain0', 'truncated']]) {
    const out = await cli(d1Standin(copy5), id);
    assert.equal(out.result.reason, 'person_redirect_unresolvable', JSON.stringify(out.result).slice(0, 200)); assert.equal(out.result.details.reason, reason);
  }
  // 6. the scope bound is enforced BEFORE any page is read: with a smaller credit-row limit no credit page is ever requested
  const copy6 = copyWorld('diag-6');
  let pageReads = 0;
  const counting = d1Standin(copy6, {onQuery: text => { if (/^SELECT \* FROM film_person_credit_record WHERE/.test(text)) pageReads++; }});
  const refused = await cli(counting, former, {limits: {creditRecords: 0, films: 10000}});
  assert.equal(refused.result.reason, 'diagnostic_scope_too_large'); assert.equal(pageReads, 0, 'no credit page was requested');
  assert.ok(refused.result.stopEvidence.logicalStatements <= 20, 'only the discovery reads were issued: ' + refused.result.stopEvidence.logicalStatements);
  // 6b. the LOGICAL statement bound is enforced BEFORE the statement is sent: with a bound of 25 exactly 25 statements reach the database
  const copy6b = copyWorld('diag-6b');
  let executed = 0;
  const metered = d1Standin(copy6b, {onQuery: () => { executed++; }});
  const budgeted = await cli(metered, former, {maxLogical: 25});
  assert.equal(budgeted.result.reason, 'diagnostic_budget_exceeded'); assert.equal(executed, 25, 'the 26th statement was refused before it was sent'); assert.deepEqual([budgeted.result.details.statements, budgeted.result.details.bound], [25, 25]);
  // 6c. the PHYSICAL guard refuses the request that would exceed the reserved bound, before sending it, and counts every attempt (the describe GET and retries included)
  {
    let sent = 0;
    const guard = V1.createPhysicalGuard();
    const wrapped = guard.wrap(async () => { sent++; return {ok: true}; });
    await wrapped('u', {}); // the describe GET
    guard.reserve(2);
    await wrapped('u', {}); await wrapped('u', {});
    await assert.rejects(wrapped('u', {}), error => error.reason === 'diagnostic_physical_budget_exceeded' && error.details.limit === 3);
    assert.equal(sent, 3); assert.equal(guard.state.requests, 3);
    guard.reserve(5); assert.equal(guard.state.limit, 6, 'the reserve is relative to the requests made before the first reservation');
  }
  // 7. multi-page former-id traversal and reader re-runs: failures are attributed to the continuation page and to the attempt
  const copy7 = copyWorld('diag-7');
  const films = Array.from({length: 250}, (_, i) => 'film:tmdb:' + (3000 + i));
  exec(copy7, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ${films.map((id, i) => `('${id}',1,'tmdb:${3000 + i}','${AT}')`).join(',')};
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ${films.map(id => `('${id}','${TA(190)}','actor',0)`).join(',')};
    INSERT INTO film_person_credit_record (film_id,person_id,record_id,role,source,source_ordinal,observed_at) VALUES ${films.map(id => `('${id}','${membership[TA(190)]}','${TA(190)}','actor','tmdb',0,'${AT}')`).join(',')};`);
  let continued = 0;
  const flaky = d1Standin(copy7, {onQuery: text => { if (/^\s*WITH RECURSIVE f\(id\)/.test(text) && !/film_id>''/.test(text) && continued++ < 3) throw Object.assign(new Error('overloaded'), {kind: 'request', details: {status: 429}}); }});
  const multi = await diagnose(flaky, membership[TA(190)]);
  assert.equal(multi.verdict, 'non_reproduction'); assert.ok(multi.sides.live.pages > 1, 'a multi-page traversal: ' + multi.sides.live.pages);
  const detail = multi.accounting.liveStatements.failureDetail;
  assert.deepEqual(detail.map(item => [item.page, item.attempt]), [[1, 0], [1, 0], [1, 1]], 'continuation page and retry attempt are attributed: ' + JSON.stringify(detail));
  assert.equal(multi.accounting.logicalStatements <= multi.accounting.bound, true);
  // 7b. the D1 compound-SELECT refusal (AIR-763: the live failure of a 20-Film page) injected into the live binding: the fixed reader answers every page, the diagnostic and the grounding stay equal to the replica
  {
    const terms = text => (text.match(/\bUNION(\s+ALL)?\b/gi) || []).length + 1;
    const d1Guard = text => { if (terms(text) >= 12) throw Object.assign(new Error('D1_ERROR: too many terms in compound SELECT at offset 0: SQLITE_ERROR'), {kind: 'request', details: {status: 400}}); };
    const guardedLive = d1Standin(copy7, {onQuery: d1Guard});
    const clean = await diagnose(guardedLive, membership[TA(190)]);
    assert.equal(clean.verdict, 'non_reproduction', clean.verdict); assert.ok(clean.sides.live.pages > 1 && clean.sides.live.films === clean.sides.replica.films);
    assert.equal(clean.accounting.liveStatements.byOutcome.ok, clean.accounting.liveStatements.logicalStatements, 'no live statement is refused');
    // and a roles statement wide enough to be a compound SELECT of one term per Film (the old shape) surfaces as the observed live transport error, classified as a statement limit
    const oldShape = d1Standin(copy7, {onQuery: d1Guard, rewrite: text => (/FROM json_each\(\?\) p$/.test(text) ? text + ' UNION ALL SELECT NULL,0,0'.repeat(19) : text)});
    const refused = await diagnose(oldShape, membership[TA(190)]).catch(error => error);
    assert.ok(refused.verdict === 'live_transport_error' || refused.reason, 'the refusal is reported, never hidden: ' + JSON.stringify(refused).slice(0, 160));
    if (refused.verdict) { assert.equal(refused.diagnostics.live.error.category, 'statement_limit'); assert.equal(refused.diagnostics.live.error.status, 400); }
  }
  // 8. arguments: strict, no state dir, private capsule outside the repository and the work dir, no other command mixed in
  const A = (...extra) => ['node', 'v1', '--target', 'iptv', '--diagnose-filmography', '--operator-sha256', sha, '--tree', TREE, '--work-dir', '/tmp/diag-w', '--person-id', 'person:director/x', ...extra];
  assert.equal(V1.parseArgs(A()).command, 'diagnose');
  for (const bad of [A('--state-dir', '/tmp/o2'), A('--keep-replica'), A('--witnesses-per-class', '3'), A('--verify'), ['node', 'v1', '--target', 'iptv', '--diagnose-filmography', '--operator-sha256', sha, '--tree', TREE, '--work-dir', '/tmp/diag-w', '--person-id', 'not a person'], A('--report-file', '/tmp/diag-w/report.json'), A('--capsule-file', path.resolve('capsule.json')), ['node', 'v1', '--target', 'iptv', '--status', '--person-id', 'person:director/x']]) assert.throws(() => V1.parseArgs(bad), error => error.name === 'OperatorStop', JSON.stringify(bad));
  // 9. the verdict function, from real runs (so the error classification is present): incomplete traversals, expected and unexpected errors, wrapped transport causes
  const make = async fn => V1.runCall({name: 'x', paged: true, run: async (env, cursor) => fn(cursor)}, {}, {retry: false});
  const okRun = films => make(async () => ({found: true, films, complete: true, nextCursor: null}));
  const errRun = error => make(async () => { throw error; });
  const f = (filmId, roles = ['director']) => ({filmId, roles});
  const A1 = [f('a'), f('b')], A2 = [f('a')];
  const expected = (films, expectError = null) => ({films, expectError});
  const verdict = async (l, r, e) => (V1.diagnoseVerdict({live: await l, replica: await r, expected: e}));
  assert.equal((await verdict(okRun(A1), okRun(A1), expected(A1))).verdict, 'non_reproduction');
  assert.equal((await verdict(okRun(A1), okRun(A1), expected(A2))).verdict, 'projection_disagreement');
  assert.equal((await verdict(okRun(A1), okRun(A2), expected(A2))).verdict, 'live_reader_mismatch');
  assert.equal((await verdict(okRun(A1), okRun(A2), expected(A1))).verdict, 'capture_or_replica_discrepancy');
  assert.equal((await verdict(okRun(A1), okRun(A2), expected([f('c')]))).verdict, 'three_way_disagreement');
  // equal INCOMPLETE traversals are not a comparison
  const stalled = () => make(async () => ({found: true, films: [f('a')], complete: false, nextCursor: 'same'}));
  assert.equal((await verdict(stalled(), stalled(), expected([f('a'), f('a')]))).verdict, 'inconclusive_traversal');
  assert.equal((await verdict(stalled(), okRun(A2), expected(A2))).verdict, 'inconclusive_traversal');
  // an expected fail-closed error: reproduced on both sides, or not reproduced where both succeed
  const nonCanonical = () => errRun(Object.assign(new Error('person_filmography_noncanonical'), {code: 'person_filmography_noncanonical'}));
  assert.equal((await verdict(nonCanonical(), nonCanonical(), expected([], 'person_filmography_noncanonical'))).verdict, 'expected_error_reproduced');
  assert.equal((await verdict(nonCanonical(), nonCanonical(), expected(A1))).verdict, 'reader_error_both_sides');
  assert.equal((await verdict(okRun(A1), okRun(A1), expected(A1, 'person_filmography_noncanonical'))).verdict, 'expected_error_not_reproduced');
  // a reader code WRAPPING a transport failure is a transport error; a bare reader code is a reader error; an unclassified error has no reader code
  const wrapped = Object.assign(new Error('film_person_unavailable'), {code: 'film_person_unavailable', cause: Object.assign(new Error('x'), {kind: 'request', details: {status: 503}})});
  const wrappedVerdict = await verdict(errRun(wrapped), okRun(A1), expected(A1));
  assert.equal(wrappedVerdict.verdict, 'live_transport_error'); assert.equal(wrappedVerdict.sides.live.error.code, 'film_person_unavailable', 'the reader code is retained in the side diagnostics'); assert.equal(wrappedVerdict.sides.live.error.status, 503);
  assert.equal((await verdict(errRun(Object.assign(new Error('x'), {code: 'person_cursor_stale'})), okRun(A1), expected(A1))).verdict, 'live_reader_error');
  assert.equal((await verdict(errRun(new Error('boom')), okRun(A1), expected(A1))).verdict, 'live_transport_error');
  assert.equal((await verdict(okRun(A1), errRun(new Error('boom')), expected(A1))).verdict, 'replica_error');
  assert.equal(V1.DIAGNOSTIC_VERDICTS.length, 13);
}
console.log('canonical-person-v1-parity: ok');
