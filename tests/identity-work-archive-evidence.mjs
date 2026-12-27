// AIR-623: the inert ADR 0234 matrix and the page read against the real ledger schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {archiveEvidenceDisposition, evidenceBeforeFilter} from '../src/domain/identity-work-archive-evidence.js';
import {admissionProof, candidateRows, filterRows, pageCandidateRows} from '../src/domain/identity-work-inventory.js';
import {CODE_MAX_CHARS, GROUP_CODES, LIST_CHUNK, LIVE_PAGE, MOVIE_SQL, PAYLOAD_MAX, REQUEST_BUDGET, evidenceCandidatePage, groupQueryEstimate, readArchiveEvidence, verdictFromRead} from '../src/identity-work-archive-evidence-read.js';
import {d1Standin} from './d1-standin.mjs';
import {d1Shape} from './get-write-audit-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {nonFunctional} from './suite-gate.mjs';

const SHA = 'a'.repeat(64);
const CODE = 'ab12';
const film = (id, tmdb) => ({status: 'film', filmId: id, tmdb});
const row = (over = {}) => ({
 evidenceKey: 'k'.repeat(64), filmId: 'film:a', relation: 'same_work', subjectKind: 'letterboxd_short_code', subjectValue: CODE,
 objectKind: 'tmdb_movie', objectValue: '42', polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check',
 sourceScope: SHA, origin: 'live', scopeEvidenceKey: null, sourceOrder: null, ...over,
});
const map = (...pairs) => new Map(pairs);
const decide = (over = {}) => archiveEvidenceDisposition({admission: null, evidence: [row()], archive: SHA, code: CODE, resolved: map(['film:a', film('film:a', '42')]), ...over});

assert.equal(decide().film.proof, 'identity_evidence');
const flipped = row({subjectKind: 'tmdb_movie', subjectValue: '42', objectKind: 'letterboxd_short_code', objectValue: CODE});
assert.equal(decide({evidence: [flipped]}).film.proof, 'identity_evidence');
for (const bad of [
 row({sourceScope: 'b'.repeat(64)}), row({route: 'unknown'}), row({method: 'owner_statement'}), row({origin: 'reconstruction'}),
 row({relation: 'candidate_for'}), row({objectKind: 'tmdb_tv', objectValue: '9'}),
]) assert.equal(decide({evidence: [bad]}).reason, 'admission_unconfirmed');
assert.equal(decide({evidence: [row({origin: 'reconstruction'})]}).coverage.reconstructedExcluded, true);

const keyA = 'a'.repeat(64);
const withdrawn = [row({evidenceKey: keyA, sourceOrder: 1}), row({polarity: 'refutes', route: 'owner_action', method: 'owner_statement', evidenceKey: 'b'.repeat(64), scopeEvidenceKey: keyA, sourceOrder: 2})];
assert.equal(decide({evidence: withdrawn}).reason, 'admission_unconfirmed');
const unknownOrder = [row({evidenceKey: keyA, sourceOrder: null}), row({polarity: 'refutes', route: 'owner_action', method: 'owner_statement', evidenceKey: 'b'.repeat(64), scopeEvidenceKey: keyA, sourceOrder: 2})];
assert.equal(decide({evidence: unknownOrder}).reason, 'admission_unconfirmed');

const confirmed = {filmId: 'film:stored', tmdb: '42'};
const same = decide({admission: confirmed, resolved: map(['film:a', film('film:survivor', '42')], ['film:stored', film('film:survivor', '42')])});
assert.equal(same.film.filmId, 'film:stored');
assert.equal(same.regression, false);
const otherMovie = decide({admission: confirmed, evidence: [row({objectValue: '99'})], resolved: map(['film:a', film('film:a', '99')], ['film:stored', film('film:stored', '42')])});
assert.equal(otherMovie.reason, 'evidence_conflict');
assert.equal(otherMovie.regression, true);
const two = [row(), row({evidenceKey: 'c'.repeat(64), filmId: 'film:b', objectValue: '99'})];
assert.equal(decide({admission: confirmed, evidence: two, resolved: map(['film:a', film('film:a', '42')], ['film:b', film('film:b', '99')], ['film:stored', film('film:stored', '42')])}).regression, true);
assert.equal(decide({evidence: two, resolved: map(['film:a', film('film:a', '42')], ['film:b', film('film:b', '99')])}).regression, false);
assert.equal(decide({admission: confirmed, evidence: []}).film.filmId, 'film:stored');
assert.equal(decide({admission: confirmed, evidence: 'unreadable'}).film.proof, 'film_rated_admission');
assert.equal(decide({evidence: 'unreadable'}).reason, 'evidence_unreadable');
assert.equal(decide({admission: 'unreadable', evidence: 'unreadable'}).reason, 'admission_unreadable');
assert.equal(decide({admission: confirmed, resolved: map(['film:a', film('film:a', '99')], ['film:stored', {status: 'unreadable'}])}).regression, false);
assert.equal(decide({admission: confirmed, resolved: map(['film:a', film('film:a', '99')], ['film:stored', {status: 'none'}])}).film.proof, 'film_rated_admission');
assert.equal(decide({resolved: map(['film:a', {status: 'none'}])}).reason, 'evidence_film_unresolved');
assert.equal(decide({admission: 'unreadable', evidence: []}).reason, 'admission_unreadable');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-air623-'));
const file = path.join(root, 'ledger.sqlite');
const names = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const migrated = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + names.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'), encoding: 'utf8'});
assert.equal(migrated.status, 0, migrated.stderr);
const sql = text => {const result = sqliteSync(['-bail', file], {input: text, encoding: 'utf8'}); assert.equal(result.status, 0, result.stderr + '\n' + text);};
const empty = '0'.repeat(64);
sql("UPDATE film_person_baseline SET state='loading', reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1; INSERT INTO canonical_receipt_watermark (id, marker_generation, entries, film_count, film_max_revision, person_count, person_max_revision, taken_at) VALUES (1, 2, 0, 0, 0, 0, 0, '2026-11-11T09:00:00.000Z'); INSERT INTO canonical_receipt_baseline_seal (id, film_digest, person_digest, sealed_at) VALUES (1, '" + empty + "', '" + empty + "', '2026-11-11T09:00:00.000Z')");
const AT = '2026-11-30T00:00:00.000Z';
const filmRow = id => `INSERT INTO film (id, contract_version, updated_at) VALUES ('${id}', 1, '${AT}')`;
sql(filmRow('film:survivor'));
sql(filmRow('film:other'));
sql(filmRow('film:stored'));
for (let hop = 1; hop <= 9; hop++) sql(filmRow('film:h' + hop));
sql(`INSERT INTO film_redirect (from_id, to_film_id, at) VALUES ('film:old', 'film:survivor', '${AT}')`);
sql(`INSERT INTO film_redirect (from_id, to_film_id, at) VALUES ('film:stored', 'film:survivor', '${AT}')`);
sql(`INSERT INTO film_redirect (from_id, to_film_id, at) VALUES ('film:long', 'film:h1', '${AT}')`);
for (let hop = 1; hop < 9; hop++) sql(`INSERT INTO film_redirect (from_id, to_film_id, at) VALUES ('film:h${hop}', 'film:h${hop + 1}', '${AT}')`);
sql(`INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:survivor', 'tmdb', '42', 1, 0)`);
sql(`INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:other', 'tmdb', '99', 1, 0)`);
const evidence = ({key, filmId, subjectKind, subjectValue, objectKind, objectValue, polarity, route, method, scope, order}) => `INSERT INTO film_identity_evidence (evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_root, source_scope, scope_evidence_key, observed_at, origin, request_id, recorded_at, source_order) VALUES ('${key}', '${filmId}', '${subjectKind}', '${subjectValue}', 'same_work', '${objectKind}', '${objectValue}', '${polarity}', '${route}', '${method}', '${SHA}', '${SHA}', ${scope ? "'" + scope + "'" : 'NULL'}, '${AT}', 'live', 'req', '${AT}', ${order == null ? 'NULL' : order})`;
const assertRow = (key, filmId, code, movie) => evidence({key, filmId, subjectKind: 'letterboxd_short_code', subjectValue: code, objectKind: 'tmdb_movie', objectValue: movie, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check'});
sql(assertRow('1'.repeat(64), 'film:old', CODE, '42'));
sql(assertRow('2'.repeat(64), 'film:other', 'cd34', '99'));
sql(assertRow('4'.repeat(64), 'film:old', 'ee56', '42'));
sql(assertRow('5'.repeat(64), 'film:long', 'uu11', '42'));
sql(evidence({key: '3'.repeat(64), filmId: 'film:survivor', subjectKind: 'letterboxd_short_code', subjectValue: CODE, objectKind: 'tmdb_movie', objectValue: '42', polarity: 'refutes', route: 'owner_action', method: 'owner_statement', scope: '1'.repeat(64), order: 1}));
const env = {DB: d1Standin(file, {maxBinds: 100})};
const page = await readArchiveEvidence(env, SHA, {codes: [CODE, 'cd34', 'ee56', 'uu11'], filmIds: ['film:stored', 'film:old', 'film:absent', 'film:long']});
assert.equal(page.status, 'read');
assert.equal(page.resolved.get('film:stored').filmId, 'film:survivor');
assert.equal(page.resolved.get('film:old').filmId, 'film:survivor');
assert.equal(page.resolved.get('film:absent').status, 'none');
assert.equal(page.resolved.get('film:long').status, 'unreadable');
const withdrawnLive = verdictFromRead(page, {code: CODE, admission: {filmId: 'film:stored', tmdb: '42'}});
assert.equal(withdrawnLive.film.proof, 'film_rated_admission');
assert.equal(withdrawnLive.regression, false);
const other = verdictFromRead(page, {code: 'cd34', admission: {filmId: 'film:stored', tmdb: '42'}});
assert.equal(other.reason, 'evidence_conflict');
assert.equal(other.regression, true);
const joined = verdictFromRead(page, {code: 'ee56', admission: null});
assert.equal(joined.film.proof, 'identity_evidence');
assert.equal(joined.film.filmId, 'film:survivor');
const viaRedirect = verdictFromRead(page, {code: 'ee56', admission: {filmId: 'film:stored', tmdb: '42'}});
assert.equal(viaRedirect.film.proof, 'film_rated_admission');
assert.equal(viaRedirect.film.filmId, 'film:stored');
const missing = verdictFromRead(page, {code: 'cd34', admission: {filmId: 'film:absent', tmdb: '42'}});
assert.equal(missing.film.proof, 'film_rated_admission');
assert.equal(missing.regression, false);
const deep = verdictFromRead(page, {code: 'uu11', admission: {filmId: 'film:stored', tmdb: '42'}});
assert.equal(deep.film.proof, 'film_rated_admission');
assert.equal(deep.regression, false);
const unread = verdictFromRead({status: 'unreadable'}, {code: CODE, admission: confirmed});
assert.equal(unread.film.proof, 'film_rated_admission');
assert.equal((await readArchiveEvidence(env, SHA, {codes: []})).status, 'unreadable');
const outside = verdictFromRead(page, {code: 'not-requested', admission: null});
assert.equal(outside.reason, 'evidence_unreadable');
assert.equal(outside.coverage.negative, false);

const manyFile = path.join(root, 'many.sqlite');
fs.copyFileSync(file, manyFile);
const manySql = text => {const result = sqliteSync(['-bail', manyFile], {input: text, encoding: 'utf8'}); assert.equal(result.status, 0, result.stderr);};
manySql(assertRow('f'.repeat(64), 'film:survivor', 'zz99', '42'));
for (let i = 0; i < 101; i++) {
 const key = i.toString(16).padStart(64, 'e');
 manySql(`INSERT INTO film_identity_evidence (evidence_key, film_id, subject_kind, subject_value, relation, object_kind, object_value, polarity, route, method, source_scope, observed_at, origin, reconstruction_run, reconstructed_from, request_id, recorded_at) VALUES ('${key}', 'film:survivor', 'letterboxd_short_code', 'zz99', 'same_work', 'tmdb_movie', '42', 'asserts', 'letterboxd_rated_archive', 'page_check', '${SHA}', NULL, 'reconstruction', 'run', 'row-${i}', 'req', '${AT}')`);
}
const extraIds = Array.from({length: 101}, (_, i) => 'film:extra' + i);
const crowded = await readArchiveEvidence({DB: d1Standin(manyFile, {maxBinds: 100})}, SHA, {codes: ['zz99', 'cd34'], filmIds: ['film:stored', ...extraIds]});
assert.equal(crowded.status, 'read');
assert.equal(crowded.resolved.get('film:extra100').status, 'none');
const hidden = verdictFromRead(crowded, {code: 'zz99', admission: null});
assert.equal(hidden.film.proof, 'identity_evidence');
assert.equal(hidden.film.filmId, 'film:survivor');
assert.equal(hidden.coverage.reconstructedExcluded, true);
assert.equal(hidden.coverage.negative, false);
assert.equal(verdictFromRead(crowded, {code: 'cd34', admission: {filmId: 'film:stored', tmdb: '42'}}).reason, 'evidence_conflict');
const query = {disposition: null, includeResolved: false, q: null};
const candidates = [
 {key: 'a', shortCode: 'aa', status: 'verified', disposition: 'resolved', reason: 'legacy_reason', film: {filmId: 'film:stored', proof: 'film_rated_admission'}, title: null},
 {key: 'b', shortCode: 'bb', status: 'waiting', disposition: 'waiting', reason: 'pending', title: null},
 {key: 'c', shortCode: 'cc', status: 'removed', disposition: 'resolved', reason: 'owner_removed', title: null},
];
assert.deepEqual(pageCandidateRows(filterRows(candidates, query), '', 25).rows.map(row => row.shortCode), ['bb']);
let asked = 0;
const composed = evidenceBeforeFilter({
 rows: candidates,
 verdictFor: code => {
  asked += 1;
  assert.equal(code, 'aa');
  return {disposition: 'needs_owner_review', reason: 'evidence_conflict', film: null, regression: true};
 },
 query, after: '', room: 25,
});
assert.equal(asked, 1);
assert.deepEqual(composed.rows.map(row => row.shortCode), ['aa', 'bb']);
assert.equal(composed.rows[0].reason, 'evidence_conflict');
assert.equal(composed.rows.find(row => row.shortCode === 'bb').reason, 'pending');
const agreed = evidenceBeforeFilter({
 rows: candidates,
 verdictFor: () => ({disposition: 'resolved', reason: null, film: {filmId: 'film:stored', proof: 'film_rated_admission'}, regression: false}),
 query, after: '', room: 1,
});
assert.deepEqual(agreed.rows.map(row => row.shortCode), ['bb']);
const kept = evidenceBeforeFilter({
 rows: candidates,
 verdictFor: () => ({disposition: 'resolved', reason: null, film: {filmId: 'film:stored', proof: 'film_rated_admission'}, regression: false}),
 query: {...query, includeResolved: true}, after: '', room: 1,
});
assert.equal(kept.rows[0].shortCode, 'aa');
assert.equal(kept.rows[0].reason, 'legacy_reason');
assert.equal(kept.rows[0].film.proof, 'film_rated_admission');
const next = evidenceBeforeFilter({
 rows: candidates,
 verdictFor: () => ({disposition: 'resolved', reason: null, film: {filmId: 'film:stored', proof: 'film_rated_admission'}, regression: false}),
 query: {...query, includeResolved: true}, after: kept.last, room: 25,
});
assert.deepEqual(next.rows.map(row => row.shortCode), ['bb', 'cc']);
assert.equal(next.rows.find(row => row.shortCode === 'cc').reason, 'owner_removed');
const liveFile = path.join(root, 'live.sqlite');
fs.copyFileSync(file, liveFile);
const liveSql = text => {const result = sqliteSync(['-bail', liveFile], {input: text, encoding: 'utf8'}); assert.equal(result.status, 0, result.stderr);};
const late = 'late';
for (let i = 0; i < LIVE_PAGE + 1; i++) {
 const key = i.toString(16).padStart(64, '9');
 const movie = i === LIVE_PAGE ? '99' : '42';
 const filmId = i === LIVE_PAGE ? 'film:other' : 'film:survivor';
 liveSql(assertRow(key, filmId, late, movie));
}
const rowStats = {read: 0, written: 0};
const liveDb = d1Standin(liveFile, {maxBinds: 100, rowStats});
const before = liveDb.calls.queries;
const live = await readArchiveEvidence({DB: liveDb}, SHA, {codes: [late], filmIds: ['film:stored']});
assert.equal(live.status, 'read');
assert.equal(live.stats.liveQueries, 2);
assert.equal(live.stats.queries, 8);
assert.equal(live.stats.rows, 107);
assert.equal(live.stats.maxPayload <= PAYLOAD_MAX, true);
assert.equal(live.byCode.get(late).length, LIVE_PAGE + 1);
assert.equal(liveDb.calls.queries - before, live.stats.queries);
assert.equal(rowStats.written, 0);
assert.equal(rowStats.read, live.stats.rows);
const decisive = verdictFromRead(live, {code: late, admission: {filmId: 'film:stored', tmdb: '42'}});
assert.equal(decisive.reason, 'evidence_conflict');
assert.equal(decisive.regression, true);
const shaped = (code, rows, resolved) => ({status: 'read', archive: SHA, codes: new Set([code]), byCode: new Map([[code, rows]]), reconstructed: new Set(), resolved});
const twoLinks = shaped('two', [
 row({evidenceKey: 'a'.repeat(64), filmId: 'film:a', subjectValue: 'two', objectValue: '42'}),
 row({evidenceKey: 'b'.repeat(64), filmId: 'film:b', subjectValue: 'two', objectValue: '99'}),
], map(['film:a', film('film:a', '42')], ['film:b', film('film:b', '99')]));
const unresolved = shaped('gone', [row({evidenceKey: 'c'.repeat(64), filmId: 'film:missing', subjectValue: 'gone'})], map(['film:missing', {status: 'none'}]));
const doc = {candidates: {late: {state: 'verified', name: 'Late', reason: 'legacy_reason'}, two: {state: 'verified', name: 'Two', reason: 'legacy_reason'}, gone: {state: 'verified', name: 'Gone', reason: 'legacy_reason'}, pending1: {state: 'pending', reason: 'still_pending'}}};
const admissions = [{archive_sha256: SHA, source_code: late, tmdb: '42', film_id: 'film:stored'}];
const inventory = candidateRows(doc, SHA, {nowMs: Date.parse(AT), admissions, isRetryable: () => false});
const reads = new Map([[late, live], ['two', twoLinks], ['gone', unresolved]]);
let composedAsks = 0;
const fromReader = evidenceBeforeFilter({
 rows: inventory,
 verdictFor: code => {
  composedAsks += 1;
  return verdictFromRead(reads.get(code), {code, admission: admissionProof(admissions, SHA, code)});
 },
 query: {disposition: null, includeResolved: true, q: null}, after: '', room: 25,
});
assert.equal(composedAsks, 3);
const shown = Object.fromEntries(fromReader.rows.map(row => [row.shortCode, row.reason]));
assert.equal(shown.late, 'evidence_conflict');
assert.equal(shown.two, 'evidence_conflict');
assert.equal(shown.gone, 'evidence_film_unresolved');
assert.equal(inventory.find(row => row.shortCode === 'pending1').reason, 'still_pending');
// Sizes. Read-only D1 observation 2026-12-01: 36 archives, 742 admissions, largest archive 703. That is a lower-bound proxy:
// a verified candidate may have no admission, and no candidate document exists in D1 at this marker (manifest count 0).
// The supported bounds are the admission cap of the route (5000 rows) and the 2 MiB document cap (about 11 096 typical entries).
// Fixture: every code has its own surviving Film with its own trusted movie, half of the admissions name a Film that does not
// exist, every third code has a second live row naming another Film, every fourth code reaches its Film through a redirect.
const seedArchive = (n, name, {conflictFrom = null} = {}) => {
 const target = path.join(root, name + '.sqlite');
 fs.copyFileSync(file, target);
 const codes = Array.from({length: n}, (_, i) => 'c' + String(i).padStart(5, '0'));
 const adm = [];
 const out = ['BEGIN;'];
 const key = (kind, i) => kind + i.toString(16).padStart(63, '0');
 for (let i = 0; i < n; i++) {
  out.push(filmRow('film:s' + i) + ';');
  out.push(`INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:s${i}', 'tmdb', '${1000 + i}', 1, 0);`);
  const via = i % 4 === 0 ? 'film:old' + i : 'film:s' + i;
  if (i % 4 === 0) out.push(`INSERT INTO film_redirect (from_id, to_film_id, at) VALUES ('film:old${i}', 'film:s${i}', '${AT}');`);
  out.push(assertRow(key('a', i), via, codes[i], String(1000 + i)) + ';');
  if (conflictFrom === null ? i % 3 === 0 : i >= conflictFrom) out.push(assertRow(key('b', i), 'film:s' + ((i + 1) % n), codes[i], String(1000 + ((i + 1) % n))) + ';');
  adm.push(i % 2 === 0 ? 'film:s' + i : 'film:missing' + i);
 }
 out.push('COMMIT;');
 const seeded = sqliteSync(['-bail', target], {input: out.join('\n'), encoding: 'utf8', maxBuffer: 1 << 28});
 assert.equal(seeded.status, 0, seeded.stderr);
 return {target, codes, adm};
};
const chunksOf = n => Math.ceil(n / LIST_CHUNK);
// Worst case per read: one live query and one reconstruction query per code chunk, one withdrawal chunk per 50 live rows,
// one redirect chunk and one movie chunk per 50 distinct film ids (evidence survivors plus admission ids).
const boundFor = (codes, liveRows, filmIds) => chunksOf(codes) * 2 + chunksOf(liveRows) + chunksOf(filmIds) * 2;
for (const n of [703, 5000]) {
 const {target, codes, adm} = seedArchive(n, 'big' + n);
 const rows = {read: 0, written: 0};
 const db = d1Standin(target, {maxBinds: 100, rowStats: rows});
 const big = await readArchiveEvidence({DB: db}, SHA, {codes, filmIds: adm});
 assert.equal(big.status, 'read');
 const liveRows = n + Math.ceil(n / 3);
 assert.equal(big.stats.liveQueries >= chunksOf(n), true);
 assert.equal(big.stats.queries <= boundFor(n, liveRows, 2 * n), true);
 assert.equal(big.stats.queries < REQUEST_BUDGET.queries, true);
 assert.equal(big.stats.maxPayload <= PAYLOAD_MAX, true);
 assert.equal(rows.written, 0);
 // a redirect-reached survivor, an own-survivor code, a conflict from a second live row, a missing admission Film
 assert.equal(verdictFromRead(big, {code: codes[1], admission: null}).film.filmId, 'film:s1');
 assert.equal(verdictFromRead(big, {code: codes[4], admission: null}).film.filmId, 'film:s4');
 assert.equal(verdictFromRead(big, {code: codes[3], admission: {filmId: 'film:s3', tmdb: '1003'}}).reason, 'evidence_conflict');
 assert.equal(verdictFromRead(big, {code: codes[5], admission: {filmId: 'film:missing5', tmdb: '1005'}}).film.proof, 'film_rated_admission');
 console.log('identity-work-archive-evidence ' + n + ' codes: ' + JSON.stringify(big.stats));
}
// At the typical 2 MiB document size the worst case exceeds the budget. The read is then unreadable with its stats and reason,
// the verdict keeps the stored admission, and the whole archive is degraded: there is no partial coverage inside one read.
const doc2Mib = seedArchive(11096, 'big11096');
const spent = await readArchiveEvidence({DB: d1Standin(doc2Mib.target, {maxBinds: 100})}, SHA, {codes: doc2Mib.codes, filmIds: doc2Mib.adm});
assert.equal(spent.status, 'unreadable');
assert.equal(spent.reason, 'budget');
assert.equal(spent.stats.queries, REQUEST_BUDGET.queries);
assert.equal(spent.budget, REQUEST_BUDGET.queries);
assert.equal(verdictFromRead(spent, {code: doc2Mib.codes[0], admission: {filmId: 'film:s0', tmdb: '1000'}}).film.proof, 'film_rated_admission');
const spentVerdict = verdictFromRead(spent, {code: doc2Mib.codes[1], admission: null});
assert.equal(spentVerdict.reason, 'evidence_unreadable');
assert.equal(spentVerdict.coverage.readReason, 'budget');
assert.equal(spentVerdict.coverage.negative, false);
const tally = evidenceBeforeFilter({
 rows: [{key: 'x', shortCode: 'x1', status: 'verified', disposition: 'needs_owner_review', reason: 'admission_unconfirmed', film: null, title: null}, {key: 'y', shortCode: 'y1', status: 'pending', disposition: 'waiting', reason: 'p', title: null}],
 verdictFor: code => verdictFromRead(spent, {code, admission: null}),
 query: {disposition: null, includeResolved: true, q: null}, after: '', room: 25,
});
assert.deepEqual(tally.evidence, {verified: 1, unreadable: 1, byReason: {budget: 1}});
assert.equal(tally.rows[0].reason, 'admission_unconfirmed');
// Exhaustion early and late, and budget input that is not an integer.
const small = seedArchive(703, 'small');
const full = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: small.codes, filmIds: small.adm});
for (const queries of [5, full.stats.queries - 1]) {
 const cut = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: small.codes, filmIds: small.adm, budget: {queries}});
 assert.equal(cut.reason, 'budget');
 assert.equal(cut.stats.queries, queries);
}
for (const bad of [0, -1, 1.5, '800', null, undefined]) {
 const refused = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: small.codes, filmIds: small.adm, budget: {queries: bad}});
 assert.equal(refused.reason, 'budget_invalid');
}
assert.equal((await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: small.codes, budget: null})).reason, 'budget_invalid');
// List elements are validated by the schema they come from (a stored short code is 1 to 300 characters), and lists are split by UTF-8 size.
const accepted = Array.from({length: 50}, (_, i) => 'é'.repeat(120) + i);
const acceptedRead = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: accepted});
assert.equal(acceptedRead.status, 'read');
assert.equal(acceptedRead.stats.rejected, 0);
assert.equal(acceptedRead.stats.liveQueries, 1);
// 40 valid codes of 290 four-byte characters are 46 KB of list: valid values are split into more lists, never dropped.
const emoji = Array.from({length: 40}, (_, i) => '😀'.repeat(CODE_MAX_CHARS - 10) + i);
const emojiRead = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: emoji});
assert.equal(emojiRead.status, 'read');
assert.equal(emojiRead.stats.rejected, 0);
assert.equal(emojiRead.stats.liveQueries >= 2, true);
assert.equal(emojiRead.stats.maxPayload <= PAYLOAD_MAX, true);
const beyondSchema = '😀'.repeat(CODE_MAX_CHARS + 1);
const beyondRead = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: [CODE, beyondSchema]});
assert.equal(beyondRead.stats.rejected, 1);
assert.equal(verdictFromRead(beyondRead, {code: beyondSchema, admission: null}).coverage.readReason, 'invalid_value');
// Bounded continuation (activation contract). Candidate rows of one archive are decided in groups of GROUP_CODES in cursor order.
const verifiedDoc = codes => ({schemaVersion: 1, archiveSha256: SHA, candidates: Object.fromEntries(codes.map(code => [code, {code, state: 'verified', reason: null, name: 'F ' + code, year: 2001, rating: 4, chunk: 0, observedAt: AT, registeredAt: AT}])), checkpoint: {cursor: null, stopped: null}});
const admissionsOf = (codes, adm) => codes.map((code, i) => ({archive_sha256: SHA, source_code: code, tmdb: String(1000 + i), film_id: adm[i]}));
const walk = async (env, rows, admissions, query, {room = 25, budget} = {}) => {
 const served = [];
 const requests = [];
 const retried = [];
 let after = '';
 let groupSize;
 for (let guard = 0; guard < 400; guard++) {
  const page = await evidenceCandidatePage(env, SHA, {rows, admissions, query, after, room, budget, groupSize});
  requests.push(page);
  served.push(...page.rows);
  assert.equal(page.spent.queries <= REQUEST_BUDGET.queries, true);
  if (page.status === 'incomplete') {
   // A page that spent its allowance probing is retried at the same cursor with the code alone; only a failure of that is final.
   if (page.retry && groupSize === undefined) {retried.push(page); groupSize = page.retry.groupSize; continue;}
   return {served, requests, retried, incomplete: page};
  }
  assert.equal(page.status, 'ok');
  groupSize = undefined;
  if (page.exhausted) return {served, requests, retried};
  assert.notEqual(page.last, after, 'every request makes progress');
  after = page.last;
 }
 throw new Error('the walk did not end');
};
{
 const eq = seedArchive(703, 'eq');
 const admissions = admissionsOf(eq.codes, eq.adm);
 const rows = candidateRows(verifiedDoc(eq.codes), SHA, {nowMs: Date.parse(AT), admissions, isRetryable: () => false});
 const env2 = {DB: d1Standin(eq.target, {maxBinds: 100})};
 const everything = await readArchiveEvidence(env2, SHA, {codes: eq.codes, filmIds: eq.adm});
 for (const query of [{disposition: null, includeResolved: true, q: null}, {disposition: null, includeResolved: false, q: null}, {disposition: 'needs_owner_review', includeResolved: false, q: null}, {disposition: null, includeResolved: true, q: 'c0004'}]) {
  const whole = evidenceBeforeFilter({rows, verdictFor: code => verdictFromRead(everything, {code, admission: admissionProof(admissions, SHA, code)}), query, after: '', room: 100000});
  const paged = await walk(env2, rows, admissions, query);
  assert.deepEqual(paged.served.map(row => [row.shortCode, row.disposition, row.reason, row.film && row.film.proof]), whole.rows.map(row => [row.shortCode, row.disposition, row.reason, row.film && row.film.proof]));
  assert.equal(paged.requests.every(page => page.evidence.unreadable === 0), true);
 }
 // a page that is full stops reading: 25 rows of this archive need one group of reads, not the whole archive
 const first = await evidenceCandidatePage(env2, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, after: '', room: 25});
 assert.equal(first.spent.groups, 1);
 assert.equal(first.exhausted, false);
 assert.equal(first.rows.length, 25);
 assert.equal(first.last, first.rows[24].shortCode);
 assert.equal(first.spent.queries < REQUEST_BUDGET.queries / 10, true);
 // the caller never gets more than the provider allowance
 assert.equal((await readArchiveEvidence(env2, SHA, {codes: eq.codes.slice(0, 5), budget: {queries: 5000}})).budget, REQUEST_BUDGET.queries);
 assert.equal((await evidenceCandidatePage(env2, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, room: 25, budget: {queries: 0}})).reason, 'budget_invalid');
 // A budget that cannot read one code is `incomplete`: nothing is passed, the cursor does not move, and it is not an exhausted scan.
 const starved = await evidenceCandidatePage(env2, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, after: '', room: 100000, budget: {queries: 1}});
 assert.equal(starved.status, 'incomplete');
 assert.equal(starved.reason, 'budget_too_small');
 assert.equal(starved.exhausted, false);
 assert.equal(starved.complete, false);
 assert.equal(starved.last, '');
 assert.deepEqual(starved.rows, []);
 assert.equal(starved.evidence.blocked, rows.find(row => row.status === 'verified').shortCode);
 assert.equal(groupQueryEstimate(1) > 1, true);
 // A genuine storage failure keeps the admission-only verdict of its group, visibly, and is not a complete decision.
 const down = await evidenceCandidatePage({DB: {prepare() {throw new Error('d1 down');}}}, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, after: '', room: 100000});
 assert.equal(down.status, 'ok');
 assert.equal(down.complete, false);
 assert.equal(down.evidence.unreadable, down.evidence.verified);
 assert.equal(down.evidence.byReason.evidence_read, down.evidence.verified);
 assert.equal(down.rows.every(row => row.film === null || row.film.proof === 'film_rated_admission'), true);
 {
  // The decisive late row. 50 verified codes are one group; the budget cannot read all 50 at once, so the group is reduced to what fits
  // and the page continues after the last code it DECIDED. Five conflicts sit at positions 45 to 49 and the unresolved filter hides every other row.
  const lateSmall = seedArchive(50, 'late50', {conflictFrom: 45});
  const lateAdmissions = admissionsOf(lateSmall.codes, lateSmall.adm);
  const lateRows = candidateRows(verifiedDoc(lateSmall.codes), SHA, {nowMs: Date.parse(AT), admissions: lateAdmissions, isRetryable: () => false});
  const lateEnv2 = {DB: d1Standin(lateSmall.target, {maxBinds: 100})};
  const unresolved = {disposition: null, includeResolved: false, q: null};
  assert.equal(groupQueryEstimate(50) > 6, true);
  assert.equal(groupQueryEstimate(25) <= 6, true);
  const reduced = await walk(lateEnv2, lateRows, lateAdmissions, unresolved, {budget: {queries: 6}});
  assert.equal(reduced.incomplete, undefined);
  assert.equal(reduced.requests.length >= 2, true);
  assert.equal(reduced.requests[0].last, lateSmall.codes[24]);
  assert.equal(reduced.requests[0].evidence.stoppedBy, 'budget');
  assert.equal(reduced.requests.every(page => page.complete), true);
  assert.deepEqual(reduced.served.map(row => row.shortCode), lateSmall.codes.slice(45));
  assert.equal(reduced.served.every(row => row.reason === 'evidence_conflict'), true);
  // A code with so many live rows that it needs more than the whole request budget alone is incomplete and named, never passed.
  const denseFile = path.join(root, 'dense.sqlite');
  fs.copyFileSync(lateSmall.target, denseFile);
  const denseRows = Array.from({length: 3000}, (_, k) => assertRow((k + 1).toString(16).padStart(64, 'd'), 'film:s3', lateSmall.codes[3], String(7000 + k)) + ';').join('\n');
  const denseSeed = sqliteSync(['-bail', denseFile], {input: 'BEGIN;\n' + denseRows + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
  assert.equal(denseSeed.status, 0, denseSeed.stderr);
  const denseEnv = {DB: d1Standin(denseFile, {maxBinds: 100})};
  const tight = await walk(denseEnv, lateRows, lateAdmissions, unresolved, {budget: {queries: 60}});
  assert.equal(tight.incomplete.status, 'incomplete');
  assert.equal(tight.incomplete.reason, 'budget_too_small');
  // The blocked code is the dense one itself: it was retried alone with the whole allowance and is proven too large for it.
  assert.equal(tight.retried.length >= 1, true);
  assert.equal(tight.incomplete.evidence.blocked, lateSmall.codes[3]);
  assert.equal(tight.incomplete.last, lateSmall.codes[2]);
  assert.equal(tight.incomplete.last < lateSmall.codes[3], true);
  assert.equal(tight.incomplete.exhausted, false);
  assert.equal(tight.incomplete.complete, false);
  assert.equal(tight.served.every(row => row.shortCode < lateSmall.codes[3]), true);
  // With the whole allowance the same dense archive is decided completely: no code is skipped and the late conflicts arrive.
  const roomy = await walk(denseEnv, lateRows, lateAdmissions, unresolved, {budget: {queries: 100000}});
  assert.equal(roomy.incomplete, undefined);
  assert.deepEqual(roomy.served.map(row => row.shortCode), lateSmall.codes.slice(45));
  // Probing must not turn a code that fits into a false over-budget. The isolated cost of the dense code is measured, and a budget just
  // above it is spent probing larger groups first: the page says `retry_alone`, the same cursor retried with the code alone decides it.
  const isolated = await readArchiveEvidence(denseEnv, SHA, {codes: [lateSmall.codes[3]]});
  assert.equal(isolated.status, 'read');
  const alone = isolated.stats.queries;
  assert.equal(alone > 60, true);
  const justEnough = await walk(denseEnv, lateRows, lateAdmissions, unresolved, {budget: {queries: alone + 20}});
  assert.equal(justEnough.incomplete, undefined);
  assert.equal(justEnough.retried.length >= 1, true);
  assert.equal(justEnough.retried[0].reason, 'retry_alone');
  assert.deepEqual(justEnough.retried[0].retry, {groupSize: 1});
  assert.deepEqual(justEnough.served.map(row => row.shortCode), lateSmall.codes.slice(45));
 }
 {
  // A page that cannot finish the archive hands back a cursor and the next request continues. The budget is a fraction of one full read, not the 11,096-entry document.
  const mini = seedArchive(40, 'mini-continue', {conflictFrom: 30});
  const admissions = admissionsOf(mini.codes, mini.adm);
  const rows = candidateRows(verifiedDoc(mini.codes), SHA, {nowMs: Date.parse(AT), admissions, isRetryable: () => false});
  const fullMini = await readArchiveEvidence({DB: d1Standin(mini.target, {maxBinds: 100})}, SHA, {codes: mini.codes, filmIds: mini.adm});
  const tightBudget = fullMini.stats.queries - 1;
  const continued = await walk({DB: d1Standin(mini.target, {maxBinds: 100})}, rows, admissions, {disposition: null, includeResolved: false, q: null}, {budget: {queries: tightBudget}});
  assert.ok(continued.requests.length >= 2, 'a budget one query under a full read continues: ' + JSON.stringify({queries: fullMini.stats.queries, pages: continued.requests.length, stopped: continued.requests[0] && continued.requests[0].evidence && continued.requests[0].evidence.stoppedBy, incomplete: continued.incomplete && continued.incomplete.evidence}));
  assert.equal(continued.requests[0].evidence.stoppedBy, 'budget');
  assert.equal(continued.requests.every(page => page.spent.queries <= tightBudget), true);
  assert.equal(continued.incomplete, undefined);
  assert.equal(continued.served.length, 10);
  assert.equal(continued.served.every(row => row.reason === 'evidence_conflict'), true);
  assert.deepEqual(continued.served.map(row => row.shortCode), mini.codes.slice(30));
 }
 await nonFunctional('identity-work-archive-15k-noise', async () => {
  // A first code whose isolated read costs between 400 and 800 queries, with its decisive row last in key order: a fresh page decides it.
  const firstFile = path.join(root, 'first.sqlite');
  const base = seedArchive(50, 'first450', {conflictFrom: 45});
  fs.copyFileSync(base.target, firstFile);
  const noise = Array.from({length: 15000}, (_, k) => assertRow((k + 1).toString(16).padStart(64, 'c'), 'film:s0', base.codes[0], String(20000 + k)) + ';');
  noise.push(assertRow('f'.repeat(64), 'film:s1', base.codes[0], '1001') + ';');
  const firstSeed = sqliteSync(['-bail', firstFile], {input: 'BEGIN;\n' + noise.join('\n') + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
  assert.equal(firstSeed.status, 0, firstSeed.stderr);
  const firstEnv = {DB: d1Standin(firstFile, {maxBinds: 100})};
  const firstAdmissions = admissionsOf(base.codes, base.adm);
  const firstRows = candidateRows(verifiedDoc(base.codes), SHA, {nowMs: Date.parse(AT), admissions: firstAdmissions, isRetryable: () => false});
  const cost = (await readArchiveEvidence(firstEnv, SHA, {codes: [base.codes[0]]})).stats.queries;
  assert.equal(cost > 400 && cost < REQUEST_BUDGET.queries, true);
  const decided = await walk(firstEnv, firstRows, firstAdmissions, {disposition: null, includeResolved: false, q: null}, {budget: {queries: 100000}});
  assert.equal(decided.incomplete, undefined);
  assert.equal(decided.requests[0].spent.splits >= 1, true);
  const first = decided.served.find(row => row.shortCode === base.codes[0]);
  assert.equal(first.reason, 'evidence_conflict');
  assert.deepEqual(decided.served.map(row => row.shortCode), [base.codes[0], ...base.codes.slice(45)]);
  console.log('identity-work-archive-evidence first code of ' + cost + ' queries decided after ' + decided.requests[0].spent.splits + ' splits');
 });
}
await nonFunctional('identity-work-archive-2mib-continuation', async () => {
 // A document at the 2 MiB size: the page that needs the whole archive spends the request budget, hands back the last code it
 // examined and the next request continues there. Nothing is unreadable and the conflicts at the end of the order all arrive.
 const N = 11096;
 const late = seedArchive(N, 'late', {conflictFrom: N - 30});
 const admissions = admissionsOf(late.codes, late.adm);
 const rows = candidateRows(verifiedDoc(late.codes), SHA, {nowMs: Date.parse(AT), admissions, isRetryable: () => false});
 const rowStats = {read: 0, written: 0};
 const lateEnv = {DB: d1Standin(late.target, {maxBinds: 100, rowStats})};
 const query = {disposition: null, includeResolved: false, q: null};
 const walked = await walk(lateEnv, rows, admissions, query, {budget: {queries: 100000}});
 assert.equal(walked.requests.length >= 2, true);
 assert.equal(walked.requests.length <= 8, true);
 assert.equal(walked.requests.every(page => page.spent.queries <= REQUEST_BUDGET.queries), true);
 assert.equal(walked.requests.every(page => page.evidence.unreadable === 0), true);
 assert.equal(walked.requests[0].evidence.stoppedBy, 'budget');
 assert.equal(walked.served.length, 30);
 assert.equal(walked.served.every(row => row.reason === 'evidence_conflict'), true);
 assert.deepEqual(walked.served.map(row => row.shortCode), late.codes.slice(N - 30));
 assert.equal(rowStats.written, 0);
 console.log('identity-work-archive-evidence continuation ' + N + ' codes: ' + walked.requests.length + ' requests, queries ' + walked.requests.map(page => page.spent.queries).join('+'));
});
// A Film id that cannot exist (no `film:` prefix) is refused and counted; a valid long one is not dropped.
{
 const refusedRead = await readArchiveEvidence(env, SHA, {codes: [CODE], filmIds: ['not-a-film', 'film:' + 'x'.repeat(400), 'film:stored']});
 assert.equal(refusedRead.status, 'read');
 assert.equal(refusedRead.stats.rejected, 1);
 assert.equal(refusedRead.resolved.has('film:' + 'x'.repeat(400)), true);
 assert.equal(refusedRead.resolved.get('not-a-film').status, 'unreadable');
}
// What must fit is the serialized list. JSON escapes double a quote, so a Film id of 17 000 quotes is 17 KB raw and 34 KB serialized:
// it cannot be sent, and the outcome is an explicit unreadable, not a silent drop and not "no Film". One that fits as a singleton is sent.
{
 const escaped = 'film:' + '"'.repeat(17000);
 const fits = 'film:' + '"'.repeat(16000);
 assert.equal(escaped.length < PAYLOAD_MAX && JSON.stringify([escaped]).length > PAYLOAD_MAX, true);
 const escapedRead = await readArchiveEvidence(env, SHA, {codes: [CODE], filmIds: [escaped, fits, 'film:stored']});
 assert.equal(escapedRead.status, 'read');
 assert.equal(escapedRead.stats.rejected, 1);
 assert.equal(escapedRead.resolved.get(escaped).status, 'unreadable');
 assert.equal(escapedRead.resolved.get(fits).status, 'none');
 assert.equal(escapedRead.stats.maxPayload <= PAYLOAD_MAX, true);
 const stored = verdictFromRead(escapedRead, {code: CODE, admission: {filmId: escaped, tmdb: '42'}});
 assert.equal(stored.film.filmId, escaped);
 assert.equal(stored.film.proof, 'film_rated_admission');
}
// GET side-effect audit of the reader: every statement it sends is a read by the audit's own classifier, and it only touches the four tables of the evidence ledger and the Film identity.
{
 const sent = [];
 const audited = {DB: d1Standin(small.target, {maxBinds: 100, onQuery: async text => {sent.push(text);}})};
 const auditedCodes = small.codes.slice(0, 120);
 const auditedRows = candidateRows(verifiedDoc(auditedCodes), SHA, {nowMs: Date.parse(AT), admissions: admissionsOf(small.codes, small.adm), isRetryable: () => false});
 assert.equal((await readArchiveEvidence(audited, SHA, {codes: auditedCodes, filmIds: small.adm.slice(0, 120)})).status, 'read');
 assert.equal((await evidenceCandidatePage(audited, SHA, {rows: auditedRows, admissions: admissionsOf(small.codes, small.adm), query: {disposition: null, includeResolved: true, q: null}, room: 100})).status, 'ok');
 assert.equal(sent.length > 10, true);
 const tables = new Set();
 for (const text of sent) {
  assert.equal(d1Shape(text), null, 'not a read: ' + text.slice(0, 80));
  assert.doesNotMatch(text, /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|VACUUM|ATTACH)\b/i);
  for (const match of text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)) tables.add(match[1]);
 }
 for (const table of tables) assert.equal(['film_identity_evidence', 'film_redirect', 'film', 'film_external_id', 'film_removed', 'json_each', 'seed', 'chain'].includes(table), true, 'unexpected table ' + table);
}
// AIR-1195 / ADR 0311: a candidate of a removed Film is not offered, and the cursor passes it.
{
 const gone = seedArchive(3, 'gone');
 const admissions = admissionsOf(gone.codes, gone.adm);
 const rows = candidateRows(verifiedDoc(gone.codes), SHA, {nowMs: Date.parse(AT), admissions, isRetryable: () => false});
 const env3 = {DB: d1Standin(gone.target, {maxBinds: 100})};
 const offered = async () => (await evidenceCandidatePage(env3, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, room: 100}));
 assert.equal((await offered()).rows.length, 3);
 const removed = sqliteSync(['-bail', gone.target], {input: `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('gone-1','${gone.adm[2]}','remove',NULL,'site','${AT}');`, encoding: 'utf8'});
 assert.equal(removed.status, 0, removed.stderr);
 const page = await offered();
 assert.deepEqual(page.rows.map(row => row.shortCode), [gone.codes[0], gone.codes[1]]);
 assert.equal(page.exhausted, true);
 assert.equal(page.last, gone.codes[2]);
}

assert.equal(GROUP_CODES, LIST_CHUNK);
assert.equal(LIST_CHUNK, 50);
assert.equal(MOVIE_SQL.includes('json_each'), true);
assert.equal(fs.readFileSync(new URL('../src/admin/identity-work.js', import.meta.url), 'utf8').includes('identity-work-archive-evidence'), false);
console.log('identity-work-archive-evidence: ok');
