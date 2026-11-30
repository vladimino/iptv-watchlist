// AIR-623: the inert ADR 0234 matrix (P1-A, P2-A regress) and its batch read. The live route does not call either.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {archiveEvidenceDisposition} from '../src/domain/identity-work-archive-evidence.js';
import {EVIDENCE_SQL,REDIRECT_SQL,readArchiveEvidence} from '../src/identity-work-archive-evidence-read.js';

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
assert.equal(decide().film.filmId, 'film:a');

const flipped = row({subjectKind: 'tmdb_movie', subjectValue: '42', objectKind: 'letterboxd_short_code', objectValue: CODE});
assert.equal(decide({evidence: [flipped]}).film.proof, 'identity_evidence');

for (const bad of [
 row({sourceScope: 'b'.repeat(64)}), row({route: 'unknown'}), row({method: 'owner_statement'}), row({origin: 'reconstruction'}),
 row({relation: 'candidate_for'}), row({objectKind: 'tmdb_tv', objectValue: '9'}),
]) assert.equal(decide({evidence: [bad]}).reason, 'admission_unconfirmed');
assert.equal(decide({evidence: [row({origin: 'reconstruction'})]}).coverage.reconstructedExcluded, true);
assert.equal(decide({evidence: [row({origin: 'reconstruction'})]}).coverage.negative, false);

const withdrawn = [row({evidenceKey: 'a'.repeat(64), sourceOrder: 1}), row({polarity: 'refutes', evidenceKey: 'b'.repeat(64), scopeEvidenceKey: 'a'.repeat(64), sourceOrder: 2})];
assert.equal(decide({evidence: withdrawn}).reason, 'admission_unconfirmed');
const unknownOrder = [row({evidenceKey: 'a'.repeat(64), sourceOrder: null}), row({polarity: 'refutes', evidenceKey: 'b'.repeat(64), scopeEvidenceKey: 'a'.repeat(64), sourceOrder: null})];
assert.equal(decide({evidence: unknownOrder}).reason, 'admission_unconfirmed');

const confirmed = {filmId: 'film:stored', tmdb: '42'};
const same = decide({admission: confirmed, resolved: map(['film:a', film('film:survivor', '42')], ['film:stored', film('film:survivor', '42')])});
assert.equal(same.film.proof, 'film_rated_admission');
assert.equal(same.film.filmId, 'film:stored');
assert.equal(same.regression, false);

const otherMovie = decide({admission: confirmed, evidence: [row({objectValue: '99'})], resolved: map(['film:a', film('film:a', '99')], ['film:stored', film('film:stored', '42')])});
assert.equal(otherMovie.reason, 'evidence_conflict');
assert.equal(otherMovie.regression, true);

const two = [row(), row({evidenceKey: 'c'.repeat(64), filmId: 'film:b', objectValue: '99'})];
const split = decide({admission: confirmed, evidence: two, resolved: map(['film:a', film('film:a', '42')], ['film:b', film('film:b', '99')], ['film:stored', film('film:stored', '42')])});
assert.equal(split.reason, 'evidence_conflict');
assert.equal(split.regression, true);
const splitOpen = decide({evidence: two, resolved: map(['film:a', film('film:a', '42')], ['film:b', film('film:b', '99')])});
assert.equal(splitOpen.regression, false);

assert.equal(decide({admission: confirmed, evidence: []}).film.filmId, 'film:stored');
assert.equal(decide({admission: confirmed, evidence: 'unreadable'}).film.proof, 'film_rated_admission');
assert.equal(decide({admission: confirmed, evidence: 'unreadable'}).coverage.evidence, 'unreadable');
assert.equal(decide({evidence: 'unreadable'}).reason, 'evidence_unreadable');
assert.equal(decide({admission: 'unreadable', evidence: 'unreadable'}).reason, 'admission_unreadable');
assert.equal(decide({admission: confirmed, resolved: map(['film:a', film('film:a', '42')], ['film:stored', {status: 'unreadable'}])}).film.proof, 'film_rated_admission');
assert.equal(decide({resolved: map(['film:a', {status: 'unreadable'}])}).reason, 'admission_unconfirmed');
assert.equal(decide({resolved: map(['film:a', {status: 'none'}])}).reason, 'evidence_film_unresolved');
assert.equal(decide({admission: 'unreadable', evidence: []}).reason, 'admission_unreadable');

const calls = [];
const db = {async all(sql, params) {
 calls.push({sql, params});
 if (sql === EVIDENCE_SQL) return [{evidence_key: 'k'.repeat(64), film_id: 'film:a', relation: 'same_work', subject_kind: 'letterboxd_short_code', subject_value: CODE, object_kind: 'tmdb_movie', object_value: '42', polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', source_scope: SHA, origin: 'live', scope_evidence_key: null, source_order: null}];
 if (sql === REDIRECT_SQL) return [{origin: 'film:a', cur: 'film:survivor', hops: 1, open: 0}];
 return [{film_id: 'film:survivor', value: '42'}];
}};
const read = await readArchiveEvidence({DB: db}, SHA);
assert.equal(calls.length, 3);
assert.equal(calls[0].sql, EVIDENCE_SQL);
assert.equal(calls[1].sql, REDIRECT_SQL);
assert.deepEqual(JSON.parse(calls[1].params[0]), ['film:a']);
assert.match(calls[2].sql, /film_id IN \(\?\)/);
assert.equal(read.resolved.get('film:a').filmId, 'film:survivor');
assert.equal(read.resolved.get('film:a').tmdb, '42');
const failed = {async all() { throw new Error('down'); }};
assert.equal((await readArchiveEvidence({DB: failed}, SHA)).status, 'unreadable');
assert.equal((await readArchiveEvidence({DB: failed}, SHA)).negative, false);

const route = readFileSync(new URL('../src/admin/identity-work.js', import.meta.url), 'utf8');
assert.equal(route.includes('archiveEvidenceDisposition'), false);
assert.equal(route.includes('readArchiveEvidence'), false);
assert.equal(route.includes('identity-work-archive-evidence'), false);
console.log('identity-work-archive-evidence: ok');
