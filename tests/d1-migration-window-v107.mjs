// AIR-1115: the v107 window of the existing migration operator (0108, Person name check storage).
// Offline scratch sqlite. No production apply. Assignment is not an apply GO. 0107 must already be applied before this window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV107Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-25T21:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v107', through: 108, start: 107, manifestSha256: Op.v107ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v107'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v107', '--apply', '--through', '108', '--start', '107', '--confirm', 'apply', '--manifest-sha256', Op.v107ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const objects = file => Number(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('person_name_check','person_duplicate_dismissal')")[0].n);

{
  const item = Op.V107_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0108_person_name_check.sql');
  assert.equal(serialize(buildV107Reference()), fs.readFileSync(Op.V107_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v107');
  assert.equal(Op.stepStatements(item, bytes).length, 4);
}
{
  const out = await status(migrated(107));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 107);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[108].decision, 'apply');
  assert.equal(out.facts.family.objects, 0);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(108));
  assert.equal(done.plan[108].decision, 'already_at_target');
  assert.deepEqual(done.facts.family, {objects: 2});
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(107);
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 108);
  assert.equal(objects(file), 2);
  await stop(run(d1Standin(file)), 'start_mismatch');
}
{
  const file = migrated(107);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 105})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 107})), 'target_invalid');
  assert.equal(version(file), 107);
  assert.equal(objects(file), 0);
}
{
  await stop(run(d1Standin(migrated(105))), 'schema_unexpected');
}
{
  const file = migrated(107);
  exec(file, 'CREATE TABLE person_name_check (id INTEGER);');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 107);
}
{
  const file = migrated(107);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 107);
  assert.equal(objects(file), 0);
}
{
  const file = migrated(107);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 108);
}

{
  // the response is lost before the batch reaches the database: classified as not landed, never retried
  const file = migrated(107);
  const db = d1Standin(file);
  let sent = 0;
  const error = await stop(run({prepare: text => db.prepare(text), async batch() { sent++; throw new Error('lost'); }}), 'lost_response_not_landed');
  assert.equal(error.details.retry, false);
  assert.equal(sent, 1);
  assert.equal(version(file), 107);
  assert.equal(objects(file), 0);
}

console.log('d1-migration-window-v107 ok');
