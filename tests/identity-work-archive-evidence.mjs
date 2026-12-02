// AIR-623: the inert ADR 0234 matrix and the page read against the real ledger schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {archiveEvidenceDisposition, evidenceBeforeFilter} from '../src/domain/identity-work-archive-evidence.js';
import {admissionProof, candidateRows, filterRows, pageCandidateRows} from '../src/domain/identity-work-inventory.js';
import {ELEMENT_MAX_BYTES, GROUP_CODES, LIST_CHUNK, LIVE_PAGE, MOVIE_SQL, PAYLOAD_MAX, REQUEST_BUDGET, evidenceCandidatePage, readArchiveEvidence, verdictFromRead} from '../src/identity-work-archive-evidence-read.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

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
// Bytes, not characters: an element is accepted by its UTF-8 size, so 50 of them always stay under the payload cap.
const accepted = Array.from({length: 50}, (_, i) => 'é'.repeat(120) + i);
const acceptedRead = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: accepted});
assert.equal(acceptedRead.status, 'read');
assert.equal(acceptedRead.stats.rejected, 0);
assert.equal(acceptedRead.stats.liveQueries, 1);
assert.equal(acceptedRead.stats.maxPayload <= PAYLOAD_MAX, true);
const tooWide = 'é'.repeat(130);
assert.equal(tooWide.length < ELEMENT_MAX_BYTES, true);
const tooWideRead = await readArchiveEvidence({DB: d1Standin(small.target, {maxBinds: 100})}, SHA, {codes: [CODE, tooWide]});
assert.equal(tooWideRead.stats.rejected, 1);
// Bounded continuation (activation contract). Candidate rows of one archive are decided in groups of GROUP_CODES in cursor order.
const verifiedDoc = codes => ({schemaVersion: 1, archiveSha256: SHA, candidates: Object.fromEntries(codes.map(code => [code, {code, state: 'verified', reason: null, name: 'F ' + code, year: 2001, rating: 4, chunk: 0, observedAt: AT, registeredAt: AT}])), checkpoint: {cursor: null, stopped: null}});
const admissionsOf = (codes, adm) => codes.map((code, i) => ({archive_sha256: SHA, source_code: code, tmdb: String(1000 + i), film_id: adm[i]}));
const walk = async (env, rows, admissions, query, {room = 25, budget} = {}) => {
 const served = [];
 const requests = [];
 let after = '';
 for (let guard = 0; guard < 200; guard++) {
  const page = await evidenceCandidatePage(env, SHA, {rows, admissions, query, after, room, budget});
  assert.equal(page.status, 'ok');
  requests.push(page);
  served.push(...page.rows);
  assert.equal(page.spent.queries <= REQUEST_BUDGET.queries, true);
  if (page.exhausted) return {served, requests};
  assert.equal(page.last > after || after === '', true, 'the cursor never goes backwards');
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
 // the first group of a request is always decided; with no usable budget it keeps the admission-only verdict and says why
 const starved = await evidenceCandidatePage(env2, SHA, {rows, admissions, query: {disposition: null, includeResolved: true, q: null}, after: '', room: 100000, budget: {queries: 1}});
 assert.equal(starved.exhausted, false);
 assert.equal(starved.evidence.stoppedBy, 'budget');
 assert.equal(starved.evidence.byReason.budget >= 1, true);
 assert.equal(starved.rows.every(row => row.reason !== 'evidence_conflict'), true);
 assert.notEqual(starved.last, '');
}
{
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
}
// Values that are not short codes or Film ids are refused before they reach a statement.
{
 const long = 'x'.repeat(ELEMENT_MAX_BYTES + 1);
 const refusedRead = await readArchiveEvidence(env, SHA, {codes: [CODE, long], filmIds: [long, 'film:stored']});
 assert.equal(refusedRead.status, 'read');
 assert.equal(refusedRead.stats.rejected, 1);
 assert.equal(refusedRead.stats.maxPayload <= PAYLOAD_MAX, true);
 const bad = verdictFromRead(refusedRead, {code: long, admission: {filmId: 'film:stored', tmdb: '42'}});
 assert.equal(bad.film.proof, 'film_rated_admission');
 assert.equal(verdictFromRead(refusedRead, {code: long, admission: null}).coverage.readReason, 'invalid_value');
 assert.equal((await readArchiveEvidence(env, SHA, {codes: [long]})).reason, 'page');
}
assert.equal(GROUP_CODES, LIST_CHUNK);
assert.equal(LIST_CHUNK, 50);
assert.equal(MOVIE_SQL.includes('json_each'), true);
assert.equal(fs.readFileSync(new URL('../src/admin/identity-work.js', import.meta.url), 'utf8').includes('identity-work-archive-evidence'), false);
console.log('identity-work-archive-evidence: ok');
