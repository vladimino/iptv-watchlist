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

const AT = '2026-12-08T10:00:00.000Z';
const now = () => AT;
const sha = V1.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, O2.operatorSha256(), 'V1 has its own exact-file pin');
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason)); return error; } assert.fail('expected ' + reason); };
const A = (...args) => ['node', 'v1', ...args];

// ---- arguments ----
assert.deepEqual(V1.parseArgs(A()), {report: {configured: false, writes: false, writeState: 'none'}});
assert.deepEqual(V1.parseArgs(A('--target', 'iptv')), {command: 'status', params: {}});
assert.deepEqual(V1.parseArgs(A('--target', 'iptv', '--estimate')), {command: 'estimate', params: {}});
assert.deepEqual(V1.parseArgs(A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', '/tmp/o2')), {command: 'verify', params: {operatorSha256: sha, stateDir: '/tmp/o2', readerScope: 'all', keyProbes: 'competing'}});
assert.equal(V1.parseArgs(A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', '/tmp/o2', '--reader-scope', 'multi', '--key-probes', 'claims', '--report-file', '/tmp/v1/report.json')).params.reportFile, '/tmp/v1/report.json');
for (const bad of [
  A('--verify'), A('--target', 'other'), A('--target', 'iptv', '--verify'), A('--target', 'iptv', '--verify', '--operator-sha256', sha),
  A('--target', 'iptv', '--verify', '--operator-sha256', 'abc', '--state-dir', '/tmp/o2'),
  A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', '/tmp/o2', '--reader-scope', 'some'),
  A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', '/tmp/o2', '--key-probes', 'none'),
  A('--target', 'iptv', '--estimate', '--state-dir', '/tmp/o2'), A('--target', 'iptv', '--status', '--operator-sha256', sha),
  A('--target', 'iptv', '--seed'), A('--target', 'iptv', '--run'), A('--target', 'iptv', '--status', '--verify'), A('--bogus'),
]) assert.throws(() => V1.parseArgs(bad), error => error.name === 'OperatorStop' && error.exit === 2, JSON.stringify(bad));
assert.throws(() => V1.parseArgs(A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', '/tmp/o2', '--report-file', '/tmp/o2/baseline.json')), error => error.reason === 'report_file_in_state_dir', 'the O2 state directory is never a report target');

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
function reconciledWorld() {
  const file = migrated();
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
    INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;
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

const dump = () => sqliteSync(['-bail', file], {input: '.dump', encoding: 'utf8', maxBuffer: 1 << 28}).stdout;
const digestOfFile = target => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
const stateBytes = () => [path.join(stateDir, 'baseline.json'), path.join(stateDir, 'facts.json')].map(digestOfFile);
const o2State = V1.loadO2State(stateDir);

// ---- status and estimate: read-only, exact counts ----
{
  const batches = db.calls.batches;
  const status = await V1.execute('status', {binding: db, now});
  assert.equal(status.decision, 'ready_for_estimate');
  assert.equal(status.missingRecords, 0);
  assert.equal(status.operatorSha256, sha);
  const est = await V1.execute('estimate', {binding: db, now});
  assert.equal(est.writes, false);
  assert.equal(est.counts.shadowRecord, ALL.length);
  assert.equal(est.counts.holders, new Set(Object.values(membership)).size);
  assert.equal(est.counts.multiRecordHolders, 2, 'the clint group and the b-actor pair: ' + JSON.stringify(est.counts));
  assert.equal(est.readerScopes.all.holders, est.counts.holders);
  assert.equal(est.readerScopes.multi.holders, est.counts.multiRecordHolders);
  assert.ok(est.readerScopes.all.readerRequestsMin <= est.readerScopes.all.readerRequestsMax);
  assert.equal(db.calls.batches, batches, 'status/estimate send no batch');
}

// ---- the reader request bounds are measured, not guessed ----
{
  const trace = [];
  const traced = d1Standin(file, {onQuery: text => trace.push(text)});
  const R = V1.READER_REQUESTS;
  const within = (value, low, high, what) => assert.ok(value >= low && value <= high, what + ': ' + value + ' not in [' + low + ',' + high + ']');
  const seen = {person: new Set(), page: new Set(), key: new Set()};
  for (const id of new Set(Object.values(membership))) {
    trace.length = 0; await Reader.readCanonicalPerson({DB: traced}, id); within(trace.length, R.personMin, R.personMax, 'readCanonicalPerson ' + id); seen.person.add(trace.length);
    trace.length = 0; const page = await Reader.readPersonFilmography({DB: traced}, {personId: id, limit: Reader.FILMOGRAPHY_MAX_LIMIT}); within(trace.length, R.pageMin, R.pageMax, 'filmography page ' + id); seen.page.add(trace.length);
    assert.equal(page.complete, true, 'one page holds the whole fixture filmography');
  }
  for (const [scheme, value] of [['tmdb_person', '190'], ['wikidata', 'Q43203'], ['tmdb_person', '999'], ['imdb_nm', 'nm0000999']]) {
    trace.length = 0; await Reader.resolvePersonByKey({DB: traced}, {scheme, value}); within(trace.length, R.keyMin, R.keyMax, 'resolvePersonByKey ' + scheme); seen.key.add(trace.length);
  }
  assert.equal(Math.min(...seen.person), R.personMin); assert.equal(Math.max(...seen.person), R.personMax);
  assert.equal(Math.min(...seen.page), R.pageMin); assert.equal(Math.max(...seen.page), R.pageMax);
  assert.equal(Math.min(...seen.key), R.keyMin); assert.equal(Math.max(...seen.key), R.keyMax);
}

// ---- verify: the passing report ----
const before = {dump: dump(), state: stateBytes()};
const trace = [];
const traced = d1Standin(file, {onQuery: text => trace.push(text)});
const report = await V1.execute('verify', {binding: traced, params: {operatorSha256: sha, stateDir, readerScope: 'all', keyProbes: 'claims'}, now});
assert.equal(report.writes, false);
assert.equal(report.ok, true, JSON.stringify(report.findings.filter(f => f.class === 'loss' || f.class === 'regression'), null, 1));
assert.equal(report.passed, true, JSON.stringify(report.findings.filter(f => f.class === 'incomplete'), null, 1));
assert.equal(report.scope.passEligible, true);
assert.equal(report.scope.holders, report.scope.cohortHolders);
assert.equal(report.reader.complete, true);
assert.equal(report.snapshot.match, true, 'supplied digests equal the recomputed ones');
assert.equal(report.summary.loss, 0);
assert.equal(report.summary.regression, 0);
assert.deepEqual(report.readerUnserved, []);
assert.equal(report.facts.lost, 0, 'facts vs the O2 baseline are lossless');
assert.equal(report.legacy?.supplied ?? true, true);
assert.ok(report.baseline.manifest.movedPersons.length > 0, 'the O2 merges moved Persons since the baseline, named per Person');
assert.ok(report.summary.expected_dedup >= 1, 'the legacy groups the shadow joined are expected dedup: ' + JSON.stringify(report.summary));
assert.ok(report.scope.keyProbed > 0, 'claims probed through the S7 resolver');
assert.equal(report.watermark.revisionsDigest, report.finalRevisionsDigest, 'the snapshot was stable across the whole read');
assert.equal(report.operatorSha256, sha);

// no side effects: only reads, no batch, the database and the O2 state are byte-identical afterwards
assert.ok(trace.length > 100 && trace.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'every statement of the whole run is a read: ' + trace.find(text => !/^\s*(SELECT|WITH)\b/i.test(text)));
assert.equal(traced.calls.batches, 0);
assert.equal(dump(), before.dump, 'the database is unchanged');
assert.deepEqual(stateBytes(), before.state, 'the O2 baseline and facts are never rewritten');

// ---- the diagnostic scope is never a pass ----
{
  const diagnostic = await V1.execute('verify', {binding: db, params: {operatorSha256: sha, stateDir, readerScope: 'multi', keyProbes: 'competing'}, now});
  assert.equal(diagnostic.scope.passEligible, false);
  assert.equal(diagnostic.ok, true);
  assert.equal(diagnostic.passed, false, 'a subset of holders cannot pass');
  assert.ok(diagnostic.findings.some(f => f.kind === 'reader_coverage_missing' && f.class === 'incomplete'));
  assert.equal(diagnostic.scope.holders, diagnostic.scope.multiRecordHolders);
}

// ---- refusals: pin, missing O2 state, no baseline before seed ----
await stop(V1.execute('verify', {binding: db, params: {operatorSha256: '0'.repeat(64), stateDir}, now}), 'operator_sha256_mismatch');
await stop(V1.execute('verify', {binding: db, params: {operatorSha256: sha, stateDir: path.join(stateDir, 'nowhere')}, now}), 'o2_state_missing');
{
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-bad-'));
  fs.copyFileSync(path.join(stateDir, 'facts.json'), path.join(bad, 'facts.json'));
  fs.writeFileSync(path.join(bad, 'baseline.json'), JSON.stringify({plan: {version: 0}}));
  await stop(V1.execute('verify', {binding: db, params: {operatorSha256: sha, stateDir: bad}, now}), 'baseline_unreadable');
  const pre = JSON.parse(fs.readFileSync(path.join(stateDir, 'baseline.json'), 'utf8')); pre.diagnostics = {missingRecords: 5};
  fs.writeFileSync(path.join(bad, 'baseline.json'), JSON.stringify(pre));
  await stop(V1.execute('verify', {binding: db, params: {operatorSha256: sha, stateDir: bad}, now}), 'baseline_before_seed');
}

// ---- a regression is reported, not rounded up: a shadow credit and an alias vanish after O2 ----
{
  const copy = file.replace(/\.sqlite$/, '-lossy.sqlite'); fs.copyFileSync(file, copy);
  exec(copy, `DELETE FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND role='actor' AND record_id='${TA(700)}'; DELETE FROM person_record_alias WHERE record_id='${TA(601)}' AND kind='name';`);
  const lossy = await V1.execute('verify', {binding: d1Standin(copy), params: {operatorSha256: sha, stateDir, readerScope: 'all', keyProbes: 'competing'}, now});
  assert.equal(lossy.ok, false);
  assert.equal(lossy.passed, false);
  assert.ok(lossy.summary.loss + lossy.summary.regression > 0, JSON.stringify(lossy.summary));
  assert.ok(lossy.facts.lost > 0, 'the lost credit/alias is named against the O2 baseline facts: ' + JSON.stringify(lossy.facts));
}

// ---- a Person moving during the read is refused, never reported as parity ----
{
  const copy = file.replace(/\.sqlite$/, '-moving.sqlite'); fs.copyFileSync(file, copy);
  let moved = false;
  const moving = d1Standin(copy, {onQuery: text => { if (!moved && /^\s*WITH RECURSIVE/i.test(text)) { moved = true; exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`); } }});
  const error = await stop(V1.execute('verify', {binding: moving, params: {operatorSha256: sha, stateDir, readerScope: 'all', keyProbes: 'competing'}, now}), 'snapshot_moved_during_verification');
  assert.equal(moved, true);
  assert.ok(error.details.moved.includes(TA(600)), 'the moved Person is named: ' + JSON.stringify(error.details));
}

// ---- a transient overload on a reader statement retries; the run still passes ----
{
  let failed = false;
  const flaky = d1Standin(file, {onQuery: text => { if (!failed && /^\s*WITH RECURSIVE/i.test(text)) { failed = true; throw new Error('D1_ERROR: overloaded, retry within a 10 second window'); } }});
  const slept = [];
  const out = await V1.execute('verify', {binding: flaky, params: {operatorSha256: sha, stateDir, readerScope: 'all', keyProbes: 'competing'}, now, sleep: async ms => { slept.push(ms); }});
  assert.equal(failed, true);
  assert.deepEqual(slept, [500], 'one bounded backoff');
  assert.equal(out.passed, true);
}

// ---- the main entry: report file is new, outside the state dir, and never overwritten ----
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-out-')), target = path.join(dir, 'v1', 'report.json');
  const argv = A('--target', 'iptv', '--verify', '--operator-sha256', sha, '--state-dir', stateDir, '--report-file', target);
  const out = await V1.runCanonicalPersonV1Parity({argv, deps: {binding: db, now}});
  assert.equal(out.exit, 0);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).passed, true);
  const again = await V1.runCanonicalPersonV1Parity({argv, deps: {binding: db, now}});
  assert.notEqual(again.exit, 0, 'an existing report is never overwritten');
  assert.deepEqual(stateBytes(), before.state);
}

// ---- dormancy: nothing in the Worker imports the runner ----
{
  const hit = fs.readdirSync('src', {recursive: true}).filter(name => String(name).endsWith('.js')).filter(name => /canonical-person-v1-parity/.test(fs.readFileSync(path.join('src', String(name)), 'utf8')));
  assert.deepEqual(hit, [], 'no Worker module imports the V1 runner');
}
console.log('canonical-person-v1-parity: ok');
