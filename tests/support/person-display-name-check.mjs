// ADR 0334: the oracle of the stored Person names. Every Person that holds a record must have a current row whose answer equals the live derivation a reader makes.
import assert from 'node:assert/strict';
import {CANONICAL_CAST_FACTS_SQL, PERSON_STORED_NAMES_SQL, canonicalCastFacts} from '../../src/film-person-authority.js';
import {canonicalCreditName} from '../../src/domain/canonical-person-read-model.js';
import {declaredLanguage} from '../../src/localization-sources.js';
import {sql} from '../prediction-d1-flow-lib.mjs';

const literal = value => "'" + value.replaceAll("'", "''") + "'";
const run = (file, text, ids) => sql(file, text.replace('json_each(?)', () => 'json_each(' + literal(JSON.stringify(ids)) + ')'));
export function nameReport(file) {
  const ids = sql(file, 'SELECT DISTINCT person_id FROM person_record ORDER BY 1').map(row => row.person_id);
  const live = new Map(canonicalCastFacts(run(file, CANONICAL_CAST_FACTS_SQL, ids)).map(row => [row.person_id, canonicalCreditName({...row, name: null}, declaredLanguage)]));
  const stored = new Map(run(file, PERSON_STORED_NAMES_SQL, ids).map(row => [row.person_id, canonicalCreditName(row, declaredLanguage)]));
  return {ids, live, stored};
}
export function assertStoredNames(file, label = '') {
  const {ids, live, stored} = nameReport(file);
  for (const id of ids) {
    assert.ok(stored.has(id), label + ' a current name row exists for ' + id);
    assert.deepEqual(stored.get(id), live.get(id), label + ' the stored name of ' + id + ' equals the live derivation');
  }
  return {ids, stored};
}
