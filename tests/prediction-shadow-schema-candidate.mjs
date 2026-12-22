import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Numbered schema package for the three staged P8 carriers (AIR-926). The owner assigned 0084, 0085 and 0086 on 20 Dec 2026.
// Assignment is not an apply GO. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {migrationFiles, migrationHead} from './migration-head.mjs';
import * as C from '../scripts/prediction-shadow-schema-candidate.mjs';

const apply = (file, text) => {
  const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8'});
  if (result.status !== 0) throw new Error(result.stderr || 'apply failed');
};
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);

{
  const head = C.chainHead();
  // AIR-926 package identity is 0084–0086. The live chain head may grow; do not pin HEAD as 0086.
  assert.equal(head.version, migrationHead());
  assert.equal(head.file, migrationFiles().at(-1));
  assert.ok(head.version >= 88, '0088 is on the chain; AIR-926 stays 0084-0086');
  assert.equal(C.numberedPackagePresent(), true);
  const pack = C.buildPackage();
  assert.equal(pack.assigned, true);
  assert.equal(pack.writesNumberedFiles, false);
  assert.equal(pack.predecessor, 83);
  assert.deepEqual(pack.numbersNeeded.map(item => item.number), [84, 85, 86]);
  assert.equal(pack.candidates.length, 3);
  const numbered = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  assert.ok(numbered.includes('0087_event_publication_split_retirement.sql'));
  assert.equal(numbered.at(-1), migrationFiles().at(-1));
  assert.deepEqual(C.numberedHits().map(item => item.hits), [
    ['0084_prediction_shadow_artifact_witness.sql'],
    ['0085_film_prediction_reconciliation_decision.sql'],
    ['0086_prediction_recovery_canonical_owner.sql'],
  ]);
  for (const [index, carrier] of C.CARRIERS.entries()) {
    const pin = C.carrierPin(carrier);
    const candidate = pack.candidates[index];
    const file = C.NUMBERED_FILES[index];
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(candidate.carrier.blob, pin.blob);
    assert.equal(text, candidate.text);
    assert.equal(C.numberedFile(carrier, candidate.next), file);
    assert.match(text, new RegExp('assigned ' + String(candidate.next).padStart(4, '0')));
    assert.match(text, new RegExp('version = ' + candidate.predecessor));
    assert.ok(text.includes(fs.readFileSync(carrier.file, 'utf8').replace(/\s*$/, '\n').trim().split('\n').find(line => line.startsWith('CREATE ') || line.startsWith('INSERT '))));
    assert.equal(candidate.statements[0].includes('schema_contract'), true);
    assert.ok(text.includes(fs.readFileSync(carrier.file, 'utf8').replace(/\s*$/, '')));
  }
  assert.equal(pack.candidates[2].risk, 'elevated_rebuild');
  assert.match(pack.candidates[2].text, /two ACTIVE intents|canonical_film_id HAVING COUNT/);
}

{
  const file = migrated(83);
  const pack = C.buildPackage({predecessor: 83});
  apply(file, pack.candidates[0].text);
  assert.equal(version(file), 84);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n, 1);
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_prediction_shadow_artifact')[0].n, 0);
  apply(file, pack.candidates[1].text);
  assert.equal(version(file), 85);
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n, 0);
  apply(file, pack.candidates[2].text);
  assert.equal(version(file), 86);
  const pk = sql(file, "SELECT sql FROM sqlite_master WHERE name='prediction_recovery_intent'")[0].sql;
  assert.match(pk, /PRIMARY KEY \(cohort_id, canonical_film_id\)/);
  const full = migrated();
  assert.equal(version(full), migrationHead());
  assert.equal(sql(full, "SELECT sql FROM sqlite_master WHERE name='prediction_recovery_intent'")[0].sql, pk);
  assert.throws(() => apply(file, pack.candidates[0].text), /refused|CHECK|constraint|schema_contract/i);
}

{
  const file = migrated(83);
  const candidate = C.buildCandidate({carrier: C.CARRIERS[0], predecessor: 82, numbered: true});
  assert.throws(() => apply(file, candidate.text), /refused|CHECK|constraint|schema_contract/i);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n, 0);
  assert.equal(version(file), 83);
}

{
  const file = migrated(85);
  sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','2026-12-20T00:00:00.000Z')");
  sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
  sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_" + 'a'.repeat(24) + "','idem-key-0123456789','" + '1'.repeat(64) + "','" + '2'.repeat(64) + "','prediction_only',1,'active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
  sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_" + 'a'.repeat(24) + "','tmdb_6950','film:1','6950','prediction_only','tok-abc','active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
  const before = sql(file, 'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id, film_id');
  const rev = sql(file, 'SELECT revision r FROM prediction_recovery_revision')[0].r;
  apply(file, fs.readFileSync(C.NUMBERED_FILES[2], 'utf8'));
  assert.equal(version(file), 86);
  assert.deepEqual(sql(file, 'SELECT * FROM prediction_recovery_intent ORDER BY cohort_id, film_id'), before);
  assert.equal(sql(file, 'SELECT revision r FROM prediction_recovery_revision')[0].r, rev);
}

{
  const file = migrated(85);
  sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','2026-12-20T00:00:00.000Z')");
  sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
  sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_" + 'a'.repeat(24) + "','idem-key-0123456789','" + '1'.repeat(64) + "','" + '2'.repeat(64) + "','prediction_only',2,'active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
  sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_" + 'a'.repeat(24) + "','tmdb_6950','film:1','prediction_only','tok-abc','active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
  sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_" + 'a'.repeat(24) + "','alias_two','film:1','prediction_only','tok-two','active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
  assert.throws(() => apply(file, fs.readFileSync(C.NUMBERED_FILES[2], 'utf8')), /UNIQUE constraint failed|schema_contract|refused/i);
  assert.equal(version(file), 85);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='prediction_recovery_intent_next'")[0].n, 0);
}

{
  const source = fs.readFileSync('scripts/prediction-shadow-schema-candidate.mjs', 'utf8');
  assert.doesNotMatch(source, /writeFileSync/);
  assert.match(source, /Assignment is not an apply GO|assigned 0084/);
}

console.log('prediction-shadow-schema-candidate: ok');
