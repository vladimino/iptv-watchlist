// AIR-1065: the v103 window of the existing migration operator (0104, retirement of the legacy projector tables and the enrichment row of projection_run).
// Offline scratch sqlite. No production apply. Assignment is not an apply GO. 0103 must already be applied before this window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV103Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-25T18:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v103', through: 104, start: 103, manifestSha256: Op.v103ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v103'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v103', '--apply', '--through', '104', '--start', '103', '--confirm', 'apply', '--manifest-sha256', Op.v103ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const objects = file => Number(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('projector_window','projection_state','projection_fence')")[0].n);
const names = file => sql(file, 'SELECT projection FROM projection_run ORDER BY projection').map(row => row.projection);
const SEED = "INSERT INTO projection_run (projection) VALUES ('enrichment'),('catalog_enrichment');" +
  "INSERT INTO projection_state (projection,kind,id,change_key,projected_at) VALUES ('enrichment','film','1','k','2026-10-01T00:00:00.000Z');";
const populated = () => { const file = migrated(103); exec(file, SEED); return file; };
const LIVE = "UPDATE projection_run SET lease_id='x', lease_until='2026-12-25T18:10:00.000Z' WHERE projection='enrichment';";
const HELD = "UPDATE projector_window SET state='held', owner='x', requested_at=" + (NOW - 1000) + ", expires_at=" + (NOW + 60000) + " WHERE id=1;";

{
  const item = Op.V103_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0104_retire_legacy_projector_tables.sql');
  assert.equal(serialize(buildV103Reference()), fs.readFileSync(Op.V103_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v103');
  assert.equal(Op.stepStatements(item, bytes, Op.V103_ALLOWED).length, 6);
}
{
  const out = await status(populated());
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 103);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[104].decision, 'apply');
  assert.equal(out.facts.family.tables, 3);
  assert.equal(out.facts.family.stateRows, 1);
  assert.equal(out.facts.family.enrichmentRows, 1);
  assert.deepEqual(out.facts.family.keptProjections, ['catalog_enrichment']);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(104));
  assert.equal(done.plan[104].decision, 'already_at_target');
  assert.equal(done.facts.family.tables, 0);
  assert.equal(done.facts.family.stateRows, null);
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = populated();
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 104);
  assert.equal(objects(file), 0);
  assert.deepEqual(names(file), ['catalog_enrichment']);
  await stop(run(d1Standin(file)), 'start_mismatch');
}
{
  const file = populated();
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 102})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 103})), 'target_invalid');
  assert.equal(version(file), 103);
  assert.equal(objects(file), 3);
}
await stop(run(d1Standin(migrated(102))), 'schema_unexpected');
for (const [statement, reason] of [[HELD, 'projector_window_open'], [LIVE, 'enrichment_lease_held'], ['INSERT INTO projection_fence (held) VALUES (1);', 'projection_fence_not_empty']]) {
  const file = populated();
  exec(file, statement);
  await stop(run(d1Standin(file)), reason);
  assert.equal(version(file), 103);
  assert.equal(objects(file), 3);
}
// a lease taken after the preflight: the SQL guard refuses the whole batch
{
  const file = populated();
  const db = d1Standin(file);
  // the SQL guard reads the database clock, so this lease is far in the future of both clocks
  const late = LIVE.replace('2026-12-25T18:10', '2999-01-01T00:00');
  const error = await stop(run({prepare: text => db.prepare(text), async batch(statements) { exec(file, late); try { return await db.batch(statements); } catch (cause) { assert.match(String(cause.message), /CHECK constraint/); throw new D1Error('statement', cause.message); } }}), 'statement_failed');
  assert.equal(error.details.fileOutcome, 'not_applied');
  assert.equal(version(file), 103);
  assert.equal(objects(file), 3);
  assert.deepEqual(names(file), ['catalog_enrichment', 'enrichment']);
}
// a partial schema is never resumed
{
  const file = populated();
  exec(file, 'DROP TABLE projection_fence;');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 103);
}
// a live writer renewing its own lease between the batch and the readback does not fail the invariant
{
  const file = populated();
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { const result = await db.batch(statements); exec(file, "UPDATE projection_run SET lease_id='y', lease_until='2999-01-01T00:00:00.000Z' WHERE projection='catalog_enrichment'; INSERT INTO projection_run (projection) VALUES ('person_enrichment_metrics');"); return result; }});
  assert.equal(out.invariants, 'hold');
}
// a lost live row is reported
{
  const file = populated();
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch(statements) { const result = await db.batch(statements); exec(file, "DELETE FROM projection_run WHERE projection='catalog_enrichment';"); return result; }}), 'landed_invariant_failed');
}
{
  const file = populated();
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 104);
}
{
  const file = populated();
  const db = d1Standin(file);
  let sent = 0;
  const error = await stop(run({prepare: text => db.prepare(text), async batch() { sent++; throw new Error('lost'); }}), 'lost_response_not_landed');
  assert.equal(error.details.retry, false);
  assert.equal(sent, 1);
  assert.equal(version(file), 103);
  assert.equal(objects(file), 3);
}

console.log('d1-migration-window-v103 ok');
