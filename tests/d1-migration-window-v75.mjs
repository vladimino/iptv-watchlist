import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-943: the v75 window of the existing migration operator (0076 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV75Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-14T09:00:00.000Z');
const at = ms => () => ms;
const sh = bytes => createHash('sha256').update(bytes).digest('hex');
const sqliteRun = (file, input) => { const r = spawnSync('sqlite3', ['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + input, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 400)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v75', through: 76, start: 75, manifestSha256: Op.v75ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v75'}});
const T = '2026-12-14T09:00:00.000Z', SHA = 'c'.repeat(64);
const populate = () => {
 const file = migrated(75);
 sqliteRun(file, `INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('s1','a',1,'${SHA}','${T}');`
  + `INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version) VALUES ('s1',1,'scan','${T}','${T}',0,'${SHA}',0);`
  + `INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('s1','scan_facts','done','r',1,'${T}'),('s1','membership','pending',NULL,0,NULL);`);
 return file;
};
const effects = file => JSON.stringify(sql(file, 'SELECT * FROM watchlist_effect ORDER BY snapshot_id, effect'));

{
 const item = Op.V75_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0076_watchlist_discovery_receipts.sql');
 assert.equal(sh(bytes), item.sha256);
 assert.equal(serialize(buildV75Reference()), fs.readFileSync(Op.V75_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v75', '--apply', '--through', '76', '--start', '75', '--confirm', 'apply', '--manifest-sha256', Op.v75ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v75');
}

{
 const file = populate();
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 75);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[76].decision, 'apply');
 assert.equal(out.facts.effectRows, 2);
 assert.equal(out.facts.carrierObjects, 0);
 const done = await status(migrated(76));
 assert.equal(done.plan[76].decision, 'already_at_target');
 assert.equal(done.facts.wake.mode, 'off');
 assert.equal(done.facts.ackRows, 0);
 assert.equal(done.facts.watermarkRows, 0);
}

{
 const file = populate();
 const before = effects(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 76);
 assert.equal(effects(file), before, 'the rebuild copies every effect row');
 assert.equal(sql(file, 'PRAGMA foreign_key_check').length, 0);
 assert.equal(out.after.facts.wake.mode, 'off');
}

{
 const file = populate();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 assert.equal(version(file), 75);
 const older = migrated(74);
 await stop(run(d1Standin(older)), 'schema_unexpected');
}

{
 const file = populate();
 const db = d1Standin(file);
 const add = () => sqliteRun(file, `INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('s1','retention','pending',NULL,0,NULL);`);
 const wrapped = {prepare: text => db.prepare(text), async batch(statements) { add(); try { await db.batch(statements); } catch (error) { throw new D1Error('statement', String(error.message)); } }};
 const error = await stop(run(wrapped), 'landed_invariant_failed');
 assert.equal(error.details.landing, 'landed');
 assert.ok(error.details.problems.includes('effect_digest'));
 assert.equal(version(file), 76, 'the batch committed the extra row with the copy; the operator does not retry');
}

{
 const file = populate();
 let sent = 0;
 const db = d1Standin(file);
 const out = await run({prepare: text => db.prepare(text), async batch(statements) { sent++; await db.batch(statements); throw new Error('lost'); }});
 assert.equal(out.transport, 'lost_response');
 assert.equal(out.landing, 'landed');
 assert.equal(sent, 1);
 const fresh = populate();
 const bare = d1Standin(fresh);
 const missed = await stop(run({prepare: text => bare.prepare(text), async batch() { throw new Error('lost'); }}), 'lost_response_not_landed');
 assert.equal(missed.details.landing, 'not_landed');
 assert.equal(version(fresh), 75);
 const broken = populate();
 const bad = d1Standin(broken);
 const refused = await stop(run({prepare: text => bad.prepare(text), async batch(statements) { try { await bad.batch([...statements, bad.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]); } catch (error) { throw new D1Error('statement', String(error.message)); } }}), 'statement_failed');
 assert.equal(refused.details.landing, 'not_landed');
 assert.equal(version(broken), 75);
 assert.equal(sql(broken, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_ack'")[0].n, 0, 'a failed batch leaves the predecessor effect table');
 assert.match(sql(broken, "SELECT sql FROM sqlite_master WHERE name='watchlist_effect'")[0].sql, /membership/);
 assert.doesNotMatch(sql(broken, "SELECT sql FROM sqlite_master WHERE name='watchlist_effect'")[0].sql, /discovery_handoff/);
}

// The CLI wrapper, not Op.execute: a committed rebuild whose digest moved is reported as committed and not accepted.
{
 const argv = () => ['node', 'op', '--target', 'iptv', '--apply', '--window', 'v75', '--through', '76', '--start', '75', '--confirm', 'apply', '--manifest-sha256', Op.v75ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const marks = [];
 const deps = binding => ({binding, bookmark: async () => 'bm-' + marks.push(1)});
 {
  marks.length = 0;
  const file = populate();
  const add = () => sqliteRun(file, `INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('s1','retention','pending',NULL,0,NULL);`);
  const db = d1Standin(file);
  let sends = 0;
  const binding = {prepare: text => db.prepare(text), async batch(statements) { sends++; add(); await db.batch(statements); }};
  const out = await Op.runD1MigrationWindowProduction({argv: argv(), deps: deps(binding), clock: at(NOW)});
  assert.equal(out.exit, 3);
  assert.equal(out.result.reason, 'landed_invariant_failed');
  assert.equal(out.result.writeState, 'committed');
  assert.equal(out.result.writes, true);
  assert.equal(out.result.retry, false);
  assert.deepEqual(out.result.applied, []);
  assert.equal(out.result.failedFileOutcome, 'landed');
  assert.equal(out.result.failedFile.version, 76);
  assert.equal(out.result.details.fileOutcome, 'landed');
  assert.equal(out.result.postState.schemaVersion, 76);
  assert.equal(out.result.bookmarkBefore, 'bm-1');
  assert.equal(out.result.bookmarkAfter, 'bm-3');
  assert.ok(out.result.bookmarks.before76);
  assert.equal(sends, 1);
  assert.equal(version(file), 76);
 }
 {
  marks.length = 0;
  const file = populate();
  const db = d1Standin(file);
  const binding = {prepare: text => db.prepare(text), async batch(statements) { try { await db.batch([...statements, db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]); } catch (error) { throw new D1Error('statement', String(error.message)); } }};
  const out = await Op.runD1MigrationWindowProduction({argv: argv(), deps: deps(binding), clock: at(NOW)});
  assert.equal(out.result.reason, 'statement_failed');
  assert.equal(out.result.writeState, 'none');
  assert.equal(out.result.writes, false);
  assert.equal(out.result.applied, undefined);
  assert.equal(version(file), 75);
 }
 {
  marks.length = 0;
  const file = populate();
  const db = d1Standin(file);
  const binding = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); sqliteRun(file, 'DROP TABLE schema_contract'); throw new Error('lost'); }};
  const out = await Op.runD1MigrationWindowProduction({argv: argv(), deps: deps(binding), clock: at(NOW)});
  assert.equal(out.result.reason, 'write_uncertain');
  assert.equal(out.result.writeState, 'unknown');
  assert.equal(out.result.writes, null);
  assert.equal(out.result.retry, false);
  assert.equal(out.result.failedFileOutcome, 'unknown');
  assert.equal(out.result.details.fileOutcome, 'unknown');
 }
 {
  marks.length = 0;
  const file = populate();
  const db = d1Standin(file);
  const binding = {prepare: text => db.prepare(text), async batch() { throw new Error('lost'); }};
  const out = await Op.runD1MigrationWindowProduction({argv: argv(), deps: deps(binding), clock: at(NOW)});
  assert.equal(out.result.reason, 'lost_response_not_landed');
  assert.equal(out.result.writeState, 'none');
  assert.equal(out.result.writes, false);
  assert.equal(version(file), 75);
 }
}

console.log('d1-migration-window-v75: ok');
