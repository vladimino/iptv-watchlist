import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-926: the v83 window of the existing migration operator (0084 witness, 0085 decision history, 0086 recovery rebuild).
// Offline scratch sqlite. No production apply. The Product Owner assigned 0084, 0085 and 0086 on 20 Dec 2026.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV83Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-20T01:30:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v83', through: 86, start: 83, manifestSha256: Op.v83ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v83'}});
const argvOf = (over = {}) => ['node', 'op', '--target', 'iptv', '--window', 'v83', '--apply', '--through', String(over.through ?? 86), '--start', String(over.start ?? 83), '--confirm', 'apply', '--manifest-sha256', Op.v83ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const recovery = file => sql(file, "SELECT cohort_id, canonical_film_id, film_id, tmdb, lid, mode, prediction_token, fingerprint_token, state, created_at, expires_at, closed_at FROM prediction_recovery_intent ORDER BY cohort_id, canonical_film_id, COALESCE(film_id,'')");
const revision = file => sql(file, 'SELECT revision FROM prediction_recovery_revision WHERE id=1')[0].revision;
const witness = file => sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_shadow_artifact'")[0].n;
const decision = file => sql(file, "SELECT COUNT(*) n FROM sqlite_master WHERE name='film_prediction_reconciliation_decision'")[0].n;
const rebuilt = file => /PRIMARY KEY \(cohort_id, canonical_film_id\)/.test(sql(file, "SELECT sql FROM sqlite_master WHERE name='prediction_recovery_intent'")[0].sql);
const COHORT = 'pr_' + 'a'.repeat(24);
const populatedV83 = () => {
 const file = migrated(83);
 sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:1',1,'Film 1','2026-12-20T00:00:00.000Z')");
 sql(file, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 sql(file, "INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('" + COHORT + "','idem-key-0123456789','" + '1'.repeat(64) + "','" + '2'.repeat(64) + "','prediction_only',1,'active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
 sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,mode,prediction_token,state,created_at,expires_at) VALUES ('" + COHORT + "','tmdb_6950','film:1','6950','prediction_only','tok-abc','active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
 return file;
};

// ---- pins, derivation, reference ----
{
 assert.deepEqual(Op.V83_MANIFEST.map(item => item.file), [
  'migrations/0084_prediction_shadow_artifact_witness.sql',
  'migrations/0085_film_prediction_reconciliation_decision.sql',
  'migrations/0086_prediction_recovery_canonical_owner.sql',
 ]);
 assert.equal(serialize(buildV83Reference()), fs.readFileSync(Op.V83_REFERENCE_FILE, 'utf8'));
 for (const item of Op.V83_MANIFEST) assert.equal(Op.filePinned(item, fs.readFileSync(item.file)), true);
 assert.equal(Op.parseArgs(argvOf()).params.window, 'v83');
 assert.match(fs.readFileSync(Op.V83_MANIFEST[0].file, 'utf8'), /WHERE id = 1 AND version = 83;\s*$/);
 assert.match(fs.readFileSync(Op.V83_MANIFEST[2].file, 'utf8'), /WHERE id = 1 AND version = 85;\s*$/);
}

// ---- status: the plan, the pinned facts, nothing written ----
{
 const file = populatedV83();
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 83);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[86].decision, 'apply');
 assert.equal(out.plan[84].decision, 'apply');
 assert.deepEqual(out.plan[86].remaining, [84, 85, 86]);
 assert.equal(out.facts.carrier.witness, false);
 assert.equal(out.facts.carrier.decision, false);
 assert.equal(out.facts.carrier.recoveryCanonicalPk, false);
 assert.equal(out.facts.carrier.recovery.length, 1);
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(86));
 assert.equal(done.plan[86].decision, 'already_at_target');
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
 assert.equal(done.facts.carrier.witness, true);
 assert.equal(done.facts.carrier.recoveryCanonicalPk, true);
}

// ---- the apply on a populated v83: empty new tables, recovery row preserved, rebuilt key ----
{
 const file = populatedV83();
 const rows = recovery(file), rev = revision(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(out.applied.length, 3);
 assert.equal(version(file), 86);
 assert.deepEqual(recovery(file), rows);
 assert.equal(revision(file), rev);
 assert.equal(witness(file), 1);
 assert.equal(decision(file), 1);
 assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_prediction_shadow_artifact')[0].n, 0);
 assert.equal(sql(file, 'SELECT COUNT(*) n FROM film_prediction_reconciliation_decision')[0].n, 0);
 assert.equal(rebuilt(file), true);
 await stop(run(d1Standin(file)), 'start_mismatch');
}

// ---- stop at 84, then continue ----
{
 const file = populatedV83();
 const first = await run(d1Standin(file), params({through: 84}));
 assert.equal(first.applied.length, 1);
 assert.equal(version(file), 84);
 assert.equal(witness(file), 1);
 assert.equal(decision(file), 0);
 const rest = await run(d1Standin(file), params({through: 86, start: 84}));
 assert.equal(rest.applied.length, 2);
 assert.equal(version(file), 86);
}

// ---- refusals before any write ----
{
 const file = populatedV83();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 82})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 83})), 'target_invalid');
 assert.equal(version(file), 83);
 assert.equal(witness(file), 0);
}
{
 const file = migrated(82);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 82);
}
{
 const file = populatedV83();
 sql(file, "INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:2',1,'Film 2','2026-12-20T00:00:00.000Z')");
 sql(file, "INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('" + COHORT + "','alias_two','film:1','prediction_only','tok-two','active','2026-12-20T00:00:00.000Z','2026-12-21T00:00:00.000Z')");
 const applied = await run(d1Standin(file), params({through: 85}));
 assert.equal(applied.applied.length, 2);
 assert.equal(version(file), 85);
 const rows = recovery(file);
 await stop(run(d1Standin(file), params({through: 86, start: 85})), 'recovery_alias_conflict');
 assert.equal(version(file), 85);
 assert.deepEqual(recovery(file), rows);
 assert.equal(rebuilt(file), false);
}

// a leftover rebuild table or an early witness is refused whole
for (const [label, setup] of [
 ['an early witness', f => sql(f, 'CREATE TABLE film_prediction_shadow_artifact (pass_id TEXT)')],
 ['a leftover rebuild table', f => sql(f, 'CREATE TABLE prediction_recovery_intent_next (cohort_id TEXT)')],
]) {
 const file = populatedV83(); setup(file);
 const rows = recovery(file);
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error, label);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), label + ' ' + error.reason);
 assert.equal(version(file), 83, label);
 assert.deepEqual(recovery(file), rows, label);
}

// ---- atomicity and uncertain outcomes ----
{
 const file = populatedV83(), rows = recovery(file);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 83);
 assert.deepEqual(recovery(file), rows);
 assert.equal(witness(file), 0);
}
{
 const file = populatedV83();
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost, params({through: 84}));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 84);
}
{
 const file = populatedV83();
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf({through: 84}), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
}

console.log('d1-migration-window-v83 ok');
