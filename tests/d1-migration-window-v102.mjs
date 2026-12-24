// AIR-1040: the v102 window of the existing migration operator (0103, retirement of the empty ratings_view and ratings_document).
// Offline scratch sqlite. No production apply. Assignment is not an apply GO. 0102 must already be applied before this window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV102Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-24T18:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v102', through: 103, start: 102, manifestSha256: Op.v102ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v102'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v102', '--apply', '--through', '103', '--start', '102', '--confirm', 'apply', '--manifest-sha256', Op.v102ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const objects = file => Number(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('ratings_view','ratings_document','ratings_view_fact_key')")[0].n);
const VIEW_ROW = "INSERT INTO ratings_view (alias_id,fact_key,rating_known,updated_at) VALUES ('a','tmdb-1',0,'2026-12-24T10:00:00.000Z');";
const DOCUMENT_ROW = "INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('k',0,'{}','e','2026-12-24T10:00:00.000Z');";

{
  const item = Op.V102_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0103_retire_ratings_document_view.sql');
  assert.equal(serialize(buildV102Reference()), fs.readFileSync(Op.V102_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v102');
  assert.equal(Op.stepStatements(item, bytes).length, 4);
}
{
  const out = await status(migrated(102));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 102);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[103].decision, 'apply');
  assert.deepEqual(out.facts.family, {objects: 3, rows: 0});
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(103));
  assert.equal(done.plan[103].decision, 'already_at_target');
  assert.deepEqual(done.facts.family, {objects: 0, rows: null});
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(102);
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 103);
  assert.equal(objects(file), 0);
  await stop(run(d1Standin(file)), 'start_mismatch');
}
{
  const file = migrated(102);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 101})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 102})), 'target_invalid');
  assert.equal(version(file), 102);
  assert.equal(objects(file), 3);
}
{
  await stop(run(d1Standin(migrated(101))), 'schema_unexpected');
}
// a row in either table: refused before any write, and the row stays
for (const row of [VIEW_ROW, DOCUMENT_ROW]) {
  const file = migrated(102);
  exec(file, row);
  const error = await stop(run(d1Standin(file)), 'tables_not_empty');
  assert.equal(error.details.state.facts.family.rows, 1);
  assert.equal(version(file), 102);
  assert.equal(objects(file), 3);
}
// a row that appears after the preflight: the SQL guard refuses the whole batch
{
  const file = migrated(102);
  const db = d1Standin(file);
  const error = await stop(run({prepare: text => db.prepare(text), async batch(statements) { exec(file, VIEW_ROW); try { return await db.batch(statements); } catch (cause) { assert.match(String(cause.message), /CHECK constraint/, 'the SQL guard refused'); throw new D1Error('statement', cause.message); } }}), 'statement_failed');
  assert.equal(error.details.fileOutcome, 'not_applied');
  assert.equal(version(file), 102);
  assert.equal(objects(file), 3);
  assert.equal(Number(sql(file, 'SELECT COUNT(*) n FROM ratings_view')[0].n), 1);
}
{
  const file = migrated(102);
  exec(file, 'DROP TABLE ratings_document;');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 102);
}
{
  const file = migrated(102);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 102);
  assert.equal(objects(file), 3);
}
{
  const file = migrated(102);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 103);
}
{
  // the response is lost before the batch reaches the database: classified as not landed, never retried
  const file = migrated(102);
  const db = d1Standin(file);
  let sent = 0;
  const error = await stop(run({prepare: text => db.prepare(text), async batch() { sent++; throw new Error('lost'); }}), 'lost_response_not_landed');
  assert.equal(error.details.retry, false);
  assert.equal(sent, 1);
  assert.equal(version(file), 102);
  assert.equal(objects(file), 3);
}

console.log('d1-migration-window-v102 ok');
