// AIR-763 (ADR 0236 card V1), part 3: the grounding diagnostics and the scoped filmography diagnostic. Split from canonical-person-v1-parity.mjs so each file stays well inside the per-file time limit; the reconciled-world preamble is identical.
// Offline only: a reconciled scratch sqlite built with the real O2 operator (seed + run, saving the baseline/facts state), then
// the V1 runner over the real S7 reader and the pure S8 harness. Nothing here calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sql} from './prediction-d1-flow-lib.mjs';
import {assertChainContract, migratedChain} from './canonical-person-v1-setup.mjs';
await assertChainContract();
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

// ---- a reconciled world: the real O2 operator seeds and merges a legacy-shaped scratch database ----
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};
function reconciledWorld(prefill = true) {
  const file = migratedChain();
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
const filmWorld = (tag, setup = '') => { const copy = copyWorld(tag); if (setup) exec(copy, setup); return copy; };
const duringCapture = (copy, effect, late = false) => { let fired = false; const at = late ? /^SELECT \* FROM owner_review_entry/ : /^SELECT \* FROM film_person_credit_record ORDER BY/; return {live: d1Standin(copy, {onQuery: text => { if (!fired && at.test(text)) { fired = true; return effect(copy); } }}), fired: () => fired}; };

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

console.log('canonical-person-v1-diagnostics: ok');
