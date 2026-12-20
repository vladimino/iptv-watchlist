// Unnumbered schema package for the three staged P8 carriers. Generates SQL only: no numbered file, no assigned number, no production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import * as C from '../scripts/prediction-shadow-schema-candidate.mjs';

const apply = (file, text) => {
  const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8'});
  if (result.status !== 0) throw new Error(result.stderr || 'apply failed');
};

{
  const head = C.chainHead();
  assert.equal(head.version, 83);
  assert.equal(head.file, '0083_upstream_cooldown_resource_class.sql');
  const pack = C.buildPackage();
  assert.equal(pack.assigned, false);
  assert.equal(pack.writesNumberedFiles, false);
  assert.equal(pack.predecessor, 83);
  assert.deepEqual(pack.numbersNeeded.map(item => item.number), [84, 85, 86]);
  assert.equal(pack.candidates.length, 3);
  assert.deepEqual(C.numberedHits().every(item => item.hits.length === 0), true);
  const numbered = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name));
  assert.equal(numbered.at(-1), '0083_upstream_cooldown_resource_class.sql');
  for (const carrier of C.CARRIERS) {
    const pin = C.carrierPin(carrier);
    const candidate = pack.candidates.find(item => item.id === carrier.id);
    assert.equal(candidate.carrier.blob, pin.blob);
    assert.match(candidate.text, /UNNUMBERED CANDIDATE/);
    assert.match(candidate.text, new RegExp('version = ' + candidate.predecessor));
    assert.ok(candidate.text.includes(fs.readFileSync(carrier.file, 'utf8').trim().split('\n').find(line => line.startsWith('CREATE '))));
    assert.equal(candidate.statements[0].includes('schema_contract'), true);
  }
  assert.equal(pack.candidates[2].risk, 'elevated_rebuild');
  assert.match(pack.candidates[2].text, /two ACTIVE intents|canonical_film_id HAVING COUNT/);
}

{
  const file = migrated();
  const pack = C.buildPackage({predecessor: 83});
  apply(file, pack.candidates[0].text);
  assert.equal(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 84);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n, 1);
  apply(file, pack.candidates[1].text);
  assert.equal(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 85);
  apply(file, pack.candidates[2].text);
  assert.equal(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 86);
  const pk = sql(file, "SELECT sql FROM sqlite_master WHERE name='prediction_recovery_intent'")[0].sql;
  assert.match(pk, /PRIMARY KEY \(cohort_id, canonical_film_id\)/);
  assert.throws(() => apply(file, pack.candidates[0].text), /refused|CHECK|constraint|schema_contract/i);
}

{
  const file = migrated();
  const candidate = C.buildCandidate({carrier: C.CARRIERS[0], predecessor: 82});
  assert.throws(() => apply(file, candidate.text), /refused|CHECK|constraint|schema_contract/i);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n, 0);
}

{
  const source = fs.readFileSync('scripts/prediction-shadow-schema-candidate.mjs', 'utf8');
  assert.doesNotMatch(source, /writeFileSync|0084_|0085_|0086_/);
  assert.match(source, /assigns none|reserves no migration number|assigned: false/);
}

console.log('prediction-shadow-schema-candidate: ok');
