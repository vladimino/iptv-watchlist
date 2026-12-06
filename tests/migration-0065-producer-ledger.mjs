// AIR-772 stage 2 compatibility (ADR 0238 decisions 1, 3.1 and 7): migration 0065, the additive Producer progress baseline columns, the conservative identity_restarts backfill and the ledger trigger.
// Offline scratch sqlite only: every guard refusal leaves the database unchanged, the apply is additive, the backfill passes the 0023 triggers, no downgrade, no second apply, and the full chain ends at the terminal version.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M65 = fs.readFileSync('migrations/0065_producer_progress_identity_ledger.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M65).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
const VERIFY = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const OPEN = VERIFY + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const AT = '2026-12-06T10:00:00.000Z';
const insertChain = (id, attempts) => `INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('${id}',10,1,'pw_00000001_1','pending','${AT}',1,'${AT}','${AT}');` +
  (attempts ? `UPDATE canonical_producer_chain SET recovery_attempts=${attempts},revision=revision+1,updated_at='${AT}' WHERE programme_run_id='${id}';` : '');

const v64 = migrated(64);
assert.equal(version(v64), 64);
const base = copyOf(v64);
exec(base, OPEN);

// ---- guard refusals ----------------------------------------------------------------------------------------------------------
refuse(copyOf(migrated(63)), 'version 63');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing run table', 'DROP TABLE canonical_producer_unit_result; DROP TABLE canonical_producer_run;'],
  ['a 0023 trigger missing', 'DROP TRIGGER canonical_producer_chain_revision;'],
  ['the 0023 epoch trigger missing', 'DROP TRIGGER canonical_producer_chain_epoch;'],
  ['a column already present', 'ALTER TABLE canonical_producer_chain ADD COLUMN progress_pass INTEGER;'],
  ['the ledger column already present', 'ALTER TABLE canonical_producer_chain ADD COLUMN identity_restarts INTEGER NOT NULL DEFAULT 0;'],
  ['the trigger name taken', 'CREATE TRIGGER canonical_producer_chain_identity_ledger BEFORE DELETE ON film BEGIN SELECT 1; END;'],
  ['version 65 already', 'UPDATE schema_contract SET version=65 WHERE id=1;'],
  ['a chain with attempts while the marker is not open', insertChain('run-a', 2) + "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;"],
]) { const file = copyOf(base); exec(file, statement); refuse(file, label); }

// ---- an additive apply with the conservative backfill ------------------------------------------------------------------------
const before = names(base);
const full = copyOf(base);
exec(full, insertChain('run-attempts', 3) + insertChain('run-fresh', 0));
const rowBefore = sql(full, "SELECT * FROM canonical_producer_chain WHERE programme_run_id='run-attempts'")[0];
const freshBefore = sql(full, "SELECT * FROM canonical_producer_chain WHERE programme_run_id='run-fresh'")[0];
exec(full, M65);
assert.equal(version(full), 65);
assert.deepEqual(names(full).filter(n => !before.includes(n)), ['canonical_producer_chain_identity_ledger'], 'only the trigger is a new object');
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
const cols = sql(full, "SELECT name, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('canonical_producer_chain') WHERE name IN ('progress_generation','progress_pass','progress_mark','identity_restarts') ORDER BY cid");
assert.deepEqual(cols.map(c => c.name), ['progress_generation', 'progress_pass', 'progress_mark', 'identity_restarts']);
assert.deepEqual(cols.map(c => c.nn), [0, 0, 0, 1], 'the baseline is nullable; the ledger is NOT NULL');
assert.equal(cols[3].d, '0');
const attempts = sql(full, "SELECT * FROM canonical_producer_chain WHERE programme_run_id='run-attempts'")[0];
assert.equal(attempts.identity_restarts, 3, 'identity_restarts = recovery_attempts (the conservative upper bound)');
assert.equal(attempts.revision, rowBefore.revision + 1, 'the backfill raises the revision by exactly one');
assert.equal(attempts.owner_epoch, rowBefore.owner_epoch, 'the epoch is untouched');
assert.equal(attempts.recovery_attempts, rowBefore.recovery_attempts, 'the old counter is untouched');
for (const c of ['progress_generation', 'progress_pass', 'progress_mark']) assert.equal(attempts[c], null, c + ' is NULL: stage 2 seeds it, the migration does not');
const fresh = sql(full, "SELECT * FROM canonical_producer_chain WHERE programme_run_id='run-fresh'")[0];
assert.equal(fresh.revision, freshBefore.revision, 'a row without attempts is not touched');
assert.equal(fresh.identity_restarts, 0);
assert.notEqual(run(full, 'UPDATE schema_contract SET version=64 WHERE id=1;').status, 0, 'no downgrade');
refuse(copyOf(full), 'second apply');

// ---- the CHECKs of the new columns -------------------------------------------------------------------------------------------
for (const bad of ['progress_generation=-1', 'progress_pass=-1', 'progress_mark=-1']) {
  assert.notEqual(run(copyOf(full), `UPDATE canonical_producer_chain SET ${bad},revision=revision+1 WHERE programme_run_id='run-fresh';`).status, 0, bad + ' is refused');
}
assert.equal(run(copyOf(full), "UPDATE canonical_producer_chain SET progress_generation=10,progress_pass=2,progress_mark=5,revision=revision+1 WHERE programme_run_id='run-fresh';").status, 0, 'the baseline is writable');

{
  const terminal = Math.max(...fs.readdirSync('migrations').filter(n => /^\d{4}_.*\.sql$/.test(n)).map(n => Number(n.slice(0, 4))));
  assert.ok(terminal >= 65);
  assert.equal(version(migrated()), terminal, 'the full discovered chain ends at the discovered terminal version');
}
console.log('migration-0065-producer-ledger: guard refusals leave the database unchanged, the apply is additive with a conservative backfill that passes the 0023 triggers, no downgrade, no second apply');
