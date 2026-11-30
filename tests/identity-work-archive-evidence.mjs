// AIR-623 / ADR 0234 (Proposed): the dormant proof matrix. The live route still uses admissionProof only.
// Cases: admission alone, matching evidence, a contradictory row, two evidence movies, a withdrawal, an unreadable read,
// either same_work orientation, a redirect to the current Film, a historical film_id that no longer holds the movie,
// a reconstructed row excluded under P1 A (not a negative), and the same row qualifying under P1 B.
import assert from 'node:assert/strict';
import {archiveEvidenceVerdict} from '../src/domain/identity-work-inventory.js';

const SHA = 'a'.repeat(64);
const CODE = 'abcd';
const live = (extra = {}) => ({
  origin: 'live', relation: 'same_work', polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check',
  subjectKind: 'letterboxd_short_code', subjectValue: CODE, objectKind: 'tmdb_movie', objectValue: '603',
  sourceScope: SHA, filmId: 'film:tmdb:603', withdrawn: 'no', ...extra,
});
const admission = {filmId: 'film:tmdb:603', tmdb: '603'};
const identity = id => ({filmId: id, tmdb: id === 'film:old' ? null : id.replace('film:tmdb:', '')});
const resolve = filmId => filmId === 'film:retired' ? {filmId: 'film:tmdb:603', tmdb: '603'} : filmId === 'film:gone' ? null : identity(filmId);
const verdict = (extra = {}) => archiveEvidenceVerdict({admission: null, evidence: [], archive: SHA, code: CODE, resolveFilm: resolve, ...extra});

assert.deepEqual(verdict({admission}).film, {filmId: 'film:tmdb:603', proof: 'film_rated_admission'});
assert.equal(verdict({admission, evidence: [live()]}).film.proof, 'film_rated_admission');
assert.equal(verdict({evidence: [live()]}).film.proof, 'identity_evidence');

{
  const conflict = verdict({admission, evidence: [live({objectValue: '700', filmId: 'film:tmdb:700'})]});
  assert.equal(conflict.reason, 'evidence_conflict');
  assert.equal(conflict.regression, true);
  assert.equal(conflict.film, null);
  const kept = verdict({admission, evidence: [live({objectValue: '700', filmId: 'film:tmdb:700'})], contradiction: 'admission_wins'});
  assert.equal(kept.film.proof, 'film_rated_admission');
  assert.equal(kept.coverage.disagrees, true);
  assert.equal(kept.regression, false);
}

assert.equal(verdict({evidence: [live(), live({objectValue: '700', filmId: 'film:tmdb:700'})]}).reason, 'evidence_conflict');
assert.equal(verdict({admission, evidence: [live({withdrawn: 'yes'})]}).film.proof, 'film_rated_admission');
assert.equal(verdict({evidence: [live({withdrawn: 'unresolved'})]}).reason, 'admission_unconfirmed');
assert.equal(verdict({admission, evidence: 'unreadable'}).film.proof, 'film_rated_admission');
assert.equal(verdict({admission, evidence: 'unreadable'}).coverage.evidence, 'unreadable');
assert.equal(verdict({evidence: 'unreadable'}).reason, 'evidence_unreadable');
assert.equal(verdict({admission: 'unreadable', evidence: 'unreadable'}).reason, 'admission_unreadable');
assert.equal(verdict({admission: 'unreadable', evidence: [live()]}).film.proof, 'identity_evidence');

{
  const swapped = live({subjectKind: 'tmdb_movie', subjectValue: '603', objectKind: 'letterboxd_short_code', objectValue: CODE});
  assert.equal(verdict({evidence: [swapped]}).film.proof, 'identity_evidence');
  const redirected = verdict({evidence: [live({filmId: 'film:retired'})]});
  assert.equal(redirected.film.filmId, 'film:tmdb:603');
  const staleAdmission = verdict({admission: {filmId: 'film:retired', tmdb: '603'}});
  assert.equal(staleAdmission.film.filmId, 'film:tmdb:603');
  assert.equal(verdict({evidence: [live({filmId: 'film:gone'})]}).reason, 'evidence_film_unresolved');
  assert.equal(verdict({admission, evidence: [live({filmId: 'film:gone'})]}).film.proof, 'film_rated_admission');
  assert.equal(verdict({evidence: [live({route: 'unknown'})]}).reason, 'admission_unconfirmed');
  assert.equal(verdict({evidence: [live({polarity: 'restricts', method: 'title_year_search'})]}).reason, 'admission_unconfirmed');
}

{
  const reconstructed = live({origin: 'reconstruction'});
  const excluded = verdict({evidence: [reconstructed]});
  assert.equal(excluded.reason, 'admission_unconfirmed');
  assert.equal(excluded.coverage.reconstructedExcluded, true);
  assert.equal(excluded.coverage.negative, false);
  const allowed = verdict({evidence: [reconstructed], allowReconstruction: true});
  assert.equal(allowed.film.proof, 'identity_evidence');
  const stillAdmitted = verdict({admission, evidence: [reconstructed]});
  assert.equal(stillAdmitted.film.proof, 'film_rated_admission');
  assert.equal(stillAdmitted.coverage.negative, false);
}

assert.equal(verdict({contradiction: 'other'}).error, 'unknown_contradiction');
assert.equal(archiveEvidenceVerdict({admission: null, evidence: [], archive: SHA, code: CODE}).error, 'resolve_required');
