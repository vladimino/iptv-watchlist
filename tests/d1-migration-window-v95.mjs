// AIR-1035: the v95 window of the existing migration operator (0096, film.personal_updated_at).
// Offline scratch sqlite. No production apply. Number 0096 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO.
// 0094 must already be applied before this window. This delivery applies nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV95Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v95', through: 96, start: 95, manifestSha256: Op.v95ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v95'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v95', '--apply', '--through', '96', '--start', '95', '--confirm', 'apply', '--manifest-sha256', Op.v95ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const objects = file => Number(sql(file, "SELECT (SELECT COUNT(*) FROM sqlite_master WHERE name = 'film_personal_updated') + (SELECT COUNT(*) FROM pragma_table_info('film') WHERE name = 'personal_updated_at') AS n")[0].n);

{
  const item = Op.V95_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0096_film_recent_changes.sql');
  assert.equal(serialize(buildV95Reference()), fs.readFileSync(Op.V95_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v95');
  assert.equal(Op.stepStatements(item, bytes).length, 4);
}
{
  const out = await status(migrated(95));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 95);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[96].decision, 'apply');
  assert.equal(out.facts.family.objects, 0);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(96));
  assert.equal(done.plan[96].decision, 'already_at_target');
  assert.deepEqual(done.facts.family, {objects: 2, rows: 0});
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(95);
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 96);
  assert.equal(objects(file), 2);
  await stop(run(d1Standin(file)), 'start_mismatch');
  // A later runtime write is read back, not refused.
  exec(file, "INSERT INTO film (id, contract_version, updated_at) VALUES ('film:one',1,'2026-12-23T00:00:00.000Z'); INSERT INTO film_anticipation VALUES ('film:one','2026-12-23T09:00:00.000Z','2026-12-23');");
  const later = await status(file);
  assert.equal(later.chain.verified, true, JSON.stringify(later.chain));
  assert.equal(later.plan[96].decision, 'already_at_target');
}
{
  const file = migrated(95);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 93})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 95})), 'target_invalid');
  assert.equal(version(file), 95);
  assert.equal(objects(file), 0);
}
{
  await stop(run(d1Standin(migrated(93))), 'schema_unexpected');
}
{
  const file = migrated(95);
  exec(file, 'ALTER TABLE film ADD COLUMN personal_updated_at TEXT;');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 95);
}
{
  const file = migrated(95);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 95);
  assert.equal(objects(file), 0);
}
{
  const file = migrated(95);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 96);
}

console.log('d1-migration-window-v95 ok');
