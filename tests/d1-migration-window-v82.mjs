import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-951: the v82 window of the existing migration operator (0083, the Letterboxd resource-class cooldown carrier). Offline scratch sqlite. No production apply. The Product Owner assigned the number 0083 on 16 Dec 2026.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV82Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-16T15:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v82', through: 83, start: 82, manifestSha256: Op.v82ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v82'}});
const argvOf = over => ['node', 'op', '--target', 'iptv', '--window', 'v82', '--apply', '--through', '83', '--start', '82', '--confirm', 'apply', '--manifest-sha256', Op.v82ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const cooldown = file => sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope');
const control = file => sql(file, 'SELECT id, mode, revision, updated_at FROM upstream_coordination');
const widened = file => /letterboxd:diary/.test(sql(file, "SELECT sql FROM sqlite_master WHERE name='upstream_cooldown'")[0].sql);
const hasColumn = file => /resource_isolation/.test(sql(file, "SELECT sql FROM sqlite_master WHERE name='upstream_coordination'")[0].sql);
// A complete v82 holding the three legacy scope rows (provenance included) and the enforce control row, as production does.
const populatedV82 = () => {
 const file = migrated(82);
 sql(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd', 1800000000000, 'challenge', NULL, 'diary-x', 1799999000000), ('tmdb', 1800000100000, 'rate_limited', 30, 'tmdb-y', 1799999100000), ('wikidata', 1800000200000, 'forbidden', NULL, 'wd-z', 1799999200000)");
 sql(file, "INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, 'enforce', 2, 1799999300000)");
 return file;
};

// ---- pins, derivation, reference ----
{
 const item = Op.V82_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0083_upstream_cooldown_resource_class.sql');
 assert.equal(serialize(buildV82Reference()), fs.readFileSync(Op.V82_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v82');
 assert.match(bytes.toString('utf8'), /WHERE id = 1 AND version = 82;\s*$/);
}

// ---- status: the plan, the pinned facts, nothing written ----
{
 const file = populatedV82();
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 82);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[83].decision, 'apply');
 assert.equal(out.facts.carrier.widened, false);
 assert.equal(out.facts.carrier.hasColumn, false);
 assert.equal(out.facts.carrier.cooldown.length, 3);
 assert.equal(out.facts.carrier.coordination.mode, 'enforce');
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(83));
 assert.equal(done.plan[83].decision, 'already_at_target');
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
 assert.equal(done.facts.carrier.widened, true);
}

// ---- the apply on a populated v82: every legacy row and the control row preserved, switch off ----
{
 const file = populatedV82();
 const rows = cooldown(file), coord = control(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 83);
 assert.deepEqual(cooldown(file), rows);
 assert.deepEqual(control(file), coord);
 assert.equal(sql(file, 'SELECT resource_isolation AS r FROM upstream_coordination')[0].r, 'off');
 assert.equal(widened(file) && hasColumn(file), true);
 await stop(run(d1Standin(file)), 'start_mismatch');
 assert.deepEqual(cooldown(file), rows);
}

// ---- refusals before any write ----
{
 const file = populatedV82();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 81})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 84})), 'target_invalid');
 assert.equal(version(file), 82);
 assert.equal(widened(file), false);
}
{
 const file = migrated(81);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 81);
}
// a changed or extra dependent object or a partly applied carrier is refused whole by the verified chain, never completed
for (const [label, setup] of [
 ['an extra index', f => sql(f, 'CREATE INDEX upstream_cooldown_extra ON upstream_cooldown (until_at)')],
 ['an extra trigger', f => sql(f, 'CREATE TRIGGER upstream_cooldown_audit AFTER INSERT ON upstream_cooldown BEGIN SELECT 1; END')],
 ['a changed same-named trigger', f => { sql(f, 'DROP TRIGGER upstream_cooldown_monotonic'); sql(f, "CREATE TRIGGER upstream_cooldown_monotonic BEFORE UPDATE ON upstream_cooldown WHEN NEW.until_at < OLD.until_at - 1 BEGIN SELECT RAISE(ABORT, 'upstream_cooldown_shortened'); END"); }],
 ['a missing trigger', f => sql(f, 'DROP TRIGGER upstream_cooldown_no_delete')],
 ['the switch column already present', f => sql(f, "ALTER TABLE upstream_coordination ADD COLUMN resource_isolation TEXT NOT NULL DEFAULT 'off' CHECK (resource_isolation IN ('off', 'on'))")],
 ['a leftover rebuild table', f => sql(f, 'CREATE TABLE upstream_cooldown_next (scope TEXT)')],
]) {
 const file = populatedV82(); setup(file);
 const rows = cooldown(file);
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error, label);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), label + ' ' + error.reason);
 assert.equal(version(file), 82, label);
 assert.deepEqual(cooldown(file), rows, label);
}

// ---- atomicity and uncertain outcomes ----
{
 const file = populatedV82(), rows = cooldown(file);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 82);
 assert.deepEqual(cooldown(file), rows);
 assert.equal(widened(file), false);
}
{
 // a failure after the rebuild and before the bump leaves the legacy schema and every row
 const file = populatedV82(), rows = cooldown(file);
 const faulty = fs.readFileSync('migrations/0083_upstream_cooldown_resource_class.sql', 'utf8').replace('SET version = 83,', 'SET version = 83, id = 7,');
 const result = sqliteSync(['-bail', file], {input: 'BEGIN;\n' + faulty + '\nCOMMIT;', encoding: 'utf8'});
 assert.notEqual(result.status, 0);
 assert.equal(version(file), 82);
 assert.equal(widened(file), false);
 assert.deepEqual(cooldown(file), rows);
}
{
 const file = populatedV82();
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 83);
}
// a concurrent legal extension of a legacy cooldown after the batch is allowed; a changed control revision is committed and NOT accepted
{
 const file = populatedV82();
 const db = d1Standin(file);
 const racing = {prepare: text => db.prepare(text), async batch(statements) { const r = await db.batch(statements); sql(file, "UPDATE upstream_cooldown SET until_at = until_at + 5000 WHERE scope = 'tmdb'"); return r; }};
 const out = await run(racing);
 assert.equal(out.invariants, 'hold');
}
{
 const file = populatedV82();
 const db = d1Standin(file);
 const racing = {prepare: text => db.prepare(text), async batch(statements) { const r = await db.batch(statements); sql(file, "UPDATE upstream_coordination SET revision = 3, mode = 'observe'"); return r; }};
 const error = await stop(run(racing), 'landed_invariant_failed');
 assert.equal(error.details.fileOutcome, 'landed');
 assert.equal(error.details.retry, false);
 assert.deepEqual(error.details.problems, ['coordination_drift']);
 assert.equal(version(file), 83);
}
{
 const file = populatedV82();
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf([]), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
 assert.equal(result.writeState, 'unknown');
 assert.equal(result.retry, false);
 assert.equal(db.calls.batches, 1);
}

// the REAL writer (writeLetterboxd, UPSERT_TAIL) runs between the plan read and the batch, and again after the batch: an equal or shorter incoming deadline keeps provenance and only advances updated_at, which is ordinary traffic and never a failed landing
{
 const {writeLetterboxd} = await import('../src/upstream-cooldown.js');
 const signal = seconds => ({seconds, reason: 'challenge', retryAfter: null});
 for (const phase of ['before', 'after']) {
  const file = populatedV82(), rows = cooldown(file);
  const letterboxd = rows.find(row => row.scope === 'letterboxd');
  const shorter = {seconds: 1, reason: 'rate_limited', retryAfter: 5};
  const db = d1Standin(file);
  const write = () => writeLetterboxd({DB: d1Standin(file)}, shorter, 'racer', letterboxd.updated_at + 7000);
  const racing = {prepare: text => db.prepare(text), async batch(statements) { if (phase === 'before') await write(); const r = await db.batch(statements); if (phase === 'after') await write(); return r; }};
  const out = await run(racing);
  assert.equal(out.invariants, 'hold', phase);
  const now = cooldown(file).find(row => row.scope === 'letterboxd');
  assert.equal(now.until_at, letterboxd.until_at, phase + ': the longer deadline is kept');
  assert.equal(now.reason, letterboxd.reason, phase + ': provenance kept');
  assert.equal(now.set_by, letterboxd.set_by, phase + ': provenance kept');
  assert.ok(now.updated_at > letterboxd.updated_at, phase + ': updated_at advanced monotonically');
 }
 void signal;
}

// ---- the real entry point, with the bookmark ----
{
 const file = populatedV82(), rows = cooldown(file);
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf([]), deps: {binding: strict(d1Standin(file)), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 0);
 assert.equal(result.landing, 'landed');
 assert.equal(result.bookmarks.before83.bookmark, 'before');
 assert.equal(result.beforeImage.schemaVersion, 82);
 assert.equal(result.beforeImage.carrier.cooldown.length, 3);
 assert.equal(result.after.schemaVersion, 83);
 assert.deepEqual(cooldown(file), rows);
}

// ---- the classifier on real before/after reads ----
{
 const file = populatedV82();
 const binding = strict(d1Standin(file));
 const before = await Op.readV82(binding);
 await run(d1Standin(file));
 const after = await Op.readV82(binding);
 const item = Op.V82_MANIFEST[0];
 const clone = value => JSON.parse(JSON.stringify(value));
 assert.deepEqual(Op.classifyV82(before, after, item), {landing: 'landed', invariants: 'hold', problems: []});
 const lost = clone(after); lost.windowFacts.carrier.cooldown.pop();
 assert.deepEqual(Op.classifyV82(before, lost, item).problems, ['cooldown_row_lost']);
 const shorter = clone(after); shorter.windowFacts.carrier.cooldown[0].untilAt -= 1;
 assert.deepEqual(Op.classifyV82(before, shorter, item).problems, ['cooldown_shortened']);
 const provenance = clone(after); provenance.windowFacts.carrier.cooldown[0].setBy = 'other';
 assert.deepEqual(Op.classifyV82(before, provenance, item).problems, ['cooldown_provenance_changed']);
 const regressed = clone(after); regressed.windowFacts.carrier.cooldown[0].updatedAt -= 1;
 assert.deepEqual(Op.classifyV82(before, regressed, item).problems, ['cooldown_timestamp_regressed']);
 const advanced = clone(after); advanced.windowFacts.carrier.cooldown[0].updatedAt += 1000;
 assert.deepEqual(Op.classifyV82(before, advanced, item).problems, []);
 const malformed = clone(after); malformed.windowFacts.carrier.cooldown[0].reason = undefined; delete malformed.windowFacts.carrier.cooldown[0].reason;
 assert.deepEqual(Op.classifyV82(before, malformed, item).problems, ['cooldown_malformed']);
 const drift = clone(after); drift.windowFacts.carrier.coordination.revision += 1;
 assert.deepEqual(Op.classifyV82(before, drift, item).problems, ['coordination_drift']);
 for (const [mutate, expected] of [
  [c => { c.coordination.isolation = 'on'; }, ['isolation_not_off']],
  [c => { c.classRows = 1; }, ['class_rows_present']],
  [c => { c.widened = false; }, ['table_not_widened']],
 ]) {
  const odd = clone(after); mutate(odd.windowFacts.carrier);
  assert.deepEqual(Op.classifyV82(before, odd, item), {landing: 'landed', invariants: 'failed', problems: expected});
 }
 const unreadable = clone(after); unreadable.windowFacts.carrierReadable = false; unreadable.windowFacts.carrier = null;
 assert.equal(Op.classifyV82(before, unreadable, item).landing, 'landed');
 assert.ok(Op.classifyV82(before, unreadable, item).problems.includes('carrier_unreadable'));
 const noChain = clone(after); noChain.chain.verified = false;
 assert.equal(Op.classifyV82(before, noChain, item).landing, 'unknown');
 assert.deepEqual(Op.classifyV82(before, before, item), {landing: 'not_landed', invariants: 'hold', problems: []});
}
console.log('d1-migration-window-v82 ok');
