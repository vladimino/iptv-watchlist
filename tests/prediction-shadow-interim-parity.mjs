// AIR-889: the interim parity comparator on fixtures: an equal pair, every difference class it must not suppress, and the SELECT-only guard.
import assert from 'node:assert/strict';
import {compareParity, assertSelectOnly} from '../scripts/prediction-shadow-interim-parity.mjs';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';

const T = '2026-11-01T00:00:00.000Z';
const fpHash = 'a'.repeat(64), profileHash = 'b'.repeat(64);
function fixture() {
  const body = {predictedRating: 4, probability4Plus: 0.7, confidence: 'high', filmId: 'tmdb_7'};
  const id = sha256Hex(canonicalJson(body));
  const features = canonicalJson({plotMechanics: ['x'], moodLabels: [], execution: {}, produced: 'generated'});
  const content = canonicalJson({plotMechanics: ['x'], moodLabels: [], execution: {}, filmId: 'tmdb_7'});
  const film = 'film:one';
  return {
    pointers: [{film_id: 'tmdb_7', content_sha256: id, display_json: JSON.stringify(body), predicted_rating: 4, taste_profile_version: 2, taste_profile_hash: profileHash, prediction_prompt_version: 1, fingerprint_hash: fpHash}],
    fingerprints: [{film_id: 'tmdb_7', fingerprint_hash: fpHash, schema_version: 1, prompt_version: 1, generated_at: T, invalidated_at: null, content_sha256: sha256Hex(content), features_json: features}],
    lineage: [], queueChunks: [], redirects: [], lidFilms: [], recoveryIntents: [], shadowLineage: [], journalAfterAck: [], shadowCounts: {}, shadowRetry: [],
    externalIds: [{film_id: film, scheme: 'tmdb', value: '7', conflicting: 0}],
    shadowPointers: [{film_id: film, state: 'present', version_id: id, current_fingerprint_generation_id: 'g1'}],
    shadowVersions: [{film_id: film, version_id: id, payload_json: canonicalJson(body), payload_sha256: id, predicted_rating: 4, probability_4plus: 0.7, confidence: 'high', profile_version: 2, profile_hash: profileHash, prediction_prompt_version: 1, bound_fingerprint_hash: fpHash, bound_fingerprint_generation_id: 'g1'}],
    shadowGenerations: [{film_id: film, generation_event_id: 'g1', fingerprint_hash: fpHash, schema_version: 1, prompt_version: 1, generated_at: T, invalidated_at: null, origin: 'legacy_import', produced: 'generated'}],
    shadowContents: [{film_id: film, fingerprint_hash: fpHash, features_json: content, content_sha256: sha256Hex(content)}],
    reconciliation: [{film_id: film, historical_key: 'tmdb_7', kind: 'prediction', content_hash: id, classification: 'chosen_current', reason: 'chosen'}],
  };
}
const names = data => Object.keys(compareParity(data).differences);

assert.deepEqual(names(fixture()), []);
let data = fixture();
data.shadowPointers = []; data.shadowVersions = [];
assert.equal(compareParity(data).inventory.excludedFilms, 1);
data = fixture();
data.shadowVersions[0].payload_json = canonicalJson({predictedRating: 1});
assert.ok(names(data).includes('wrong_payload'));
data = fixture();
data.shadowGenerations[0].generated_at = null;
assert.ok(names(data).includes('wrong_generation_generated_at'));
data = fixture();
data.externalIds = [];
assert.deepEqual(names(data).filter(n => /identity|extra/.test(n)), ['extra_shadow_pointer', 'extra_shadow_version', 'identity_unmapped']);

// retry: epoch milliseconds equal the stored ISO stamp; a dropped validation summary is reported
data = fixture();
const record = {attempts: 1, retryAt: Date.parse(T), failedAt: T, kind: 'parse_error', lastRunId: 'r', validation: {issues: []}};
data.queueChunks = [{seq: 0, chunk_text: JSON.stringify({retries: {tmdb_7: record}})}];
data.shadowRetry = [{film_id: 'film:one', attempts: 1, retry_at: T, failed_at: T, kind: 'parse_error', last_run_id: 'r', validation_summary_json: null}];
assert.deepEqual(names(data), ['missing_retry_validation_summary']);
data.shadowRetry = [];
assert.deepEqual(names(data), ['missing_retry']);

assertSelectOnly('SELECT 1');
assertSelectOnly("SELECT 'delete;' AS word");
for (const sql of ['DELETE FROM film', 'SELECT 1; DELETE FROM film', 'WITH a AS (SELECT 1) INSERT INTO film SELECT * FROM a', 'PRAGMA table_info(film)']) assert.throws(() => assertSelectOnly(sql), /not_select_only/);
console.log('prediction shadow interim parity: ok');
