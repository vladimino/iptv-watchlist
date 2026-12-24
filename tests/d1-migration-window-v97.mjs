// AIR-946: the v97 window of the existing migration operator (0098, person_key_claim person_id index).
// Offline scratch sqlite. No production apply. Number 0098 assigned by the Product Owner on 24 Dec 2026. Assignment is not an apply GO.
// 0097 must already be applied before this window. This delivery applies nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV97Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v97', through: 98, start: 97, manifestSha256: Op.v97ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v97'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v97', '--apply', '--through', '98', '--start', '97', '--confirm', 'apply', '--manifest-sha256', Op.v97ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const objects = file => Number(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='person_key_claim_by_person'")[0].n);

{
  const item = Op.V97_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0098_person_key_claim_by_person.sql');
  assert.equal(serialize(buildV97Reference()), fs.readFileSync(Op.V97_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v97');
  assert.equal(Op.stepStatements(item, bytes).length, 3);
}
{
  const out = await status(migrated(97));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 97);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[98].decision, 'apply');
  assert.equal(out.facts.family.objects, 0);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(98));
  assert.equal(done.plan[98].decision, 'already_at_target');
  assert.deepEqual(done.facts.family, {objects: 1});
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(97);
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 98);
  assert.equal(objects(file), 1);
  await stop(run(d1Standin(file)), 'start_mismatch');
}
{
  const file = migrated(97);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 96})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 97})), 'target_invalid');
  assert.equal(version(file), 97);
  assert.equal(objects(file), 0);
}
{
  await stop(run(d1Standin(migrated(96))), 'schema_unexpected');
}
{
  const file = migrated(97);
  exec(file, 'CREATE INDEX person_key_claim_by_person ON person_key_claim (person_id);');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 97);
}
{
  const file = migrated(97);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 97);
  assert.equal(objects(file), 0);
}
{
  const file = migrated(97);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 98);
}

console.log('d1-migration-window-v97 ok');
