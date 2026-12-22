// AIR-1007: the v92 window of the existing migration operator (0093, nullable Stage C row fields).
// Offline scratch sqlite. No production apply. Number 0093 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO.
// 0092 must already be applied before this window. This delivery applies nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV92Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-22T13:50:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v92', through: 93, start: 92, manifestSha256: Op.v92ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v92'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v92', '--apply', '--through', '93', '--start', '92', '--confirm', 'apply', '--manifest-sha256', Op.v92ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const added = file => Number(sql(file, "SELECT (SELECT COUNT(*) FROM pragma_table_info('personal_rated_candidate')) + (SELECT COUNT(*) FROM pragma_table_info('personal_diary_identity')) AS n")[0].n);
const BASE = added(migrated(92));
const ENTRY = "INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,rev,updated_at) VALUES ('Aa1','linking','intent',0,0,'2026-12-08T10:00:00.000Z',1,'2026-12-08T10:00:00.000Z');";

{
  const item = Op.V92_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0093_personal_stage_c_fields.sql');
  assert.equal(serialize(buildV92Reference()), fs.readFileSync(Op.V92_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v92');
  assert.equal(Op.stepStatements(item, bytes).length, 15);
}
{
  const out = await status(migrated(92));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 92);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[93].decision, 'apply');
  assert.equal(out.facts.family.columns, 0);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(93));
  assert.equal(done.plan[93].decision, 'already_at_target');
  assert.equal(done.facts.family.columns, 13);
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(92);
  exec(file, ENTRY);
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 93);
  assert.equal(added(file), BASE + 13);
  assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM personal_diary_identity')[0].n, 1, 'rows preserved');
  await stop(run(d1Standin(file)), 'start_mismatch');
  // A field the delivered route fills after the apply is read back, not refused.
  exec(file, "UPDATE personal_diary_identity SET intent_tmdb='900001' WHERE lid='Aa1';");
  const later = await status(file);
  assert.equal(later.chain.verified, true, JSON.stringify(later.chain));
  assert.equal(later.plan[93].decision, 'already_at_target');
}
{
  const file = migrated(92);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 91})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 92})), 'target_invalid');
  assert.equal(version(file), 92);
  assert.equal(added(file), BASE);
}
{
  const file = migrated(91);
  await stop(run(d1Standin(file)), 'schema_unexpected');
}
{
  const file = migrated(92);
  exec(file, 'ALTER TABLE personal_diary_identity ADD COLUMN intent_tmdb TEXT;');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 92);
}
{
  const file = migrated(92);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 92);
  assert.equal(added(file), BASE);
}
{
  const file = migrated(92);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 93);
}

console.log('d1-migration-window-v92 ok');
