import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-976: the v90 window of the existing migration operator (0091, nullable published_epg_generation.discovery_replayed_at).
// Offline scratch sqlite. No production apply. Number 0091 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO.
// 0090 must already be applied before this window. This delivery does not apply either file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV90Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-21T13:50:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v90', through: 91, start: 90, manifestSha256: Op.v90ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v90'}});
const argvOf = (over = []) => ['node', 'op', '--target', 'iptv', '--window', 'v90', '--apply', '--through', '91', '--start', '90', '--confirm', 'apply', '--manifest-sha256', Op.v90ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const hasColumn = file => sql(file, "SELECT name FROM pragma_table_info('published_epg_generation') WHERE name='discovery_replayed_at'").length === 1;

{
 const item = Op.V90_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0091_discovery_replayed_mark.sql');
 assert.equal(serialize(buildV90Reference()), fs.readFileSync(Op.V90_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v90');
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
}

{
 const file = migrated(90);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 90);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[91].decision, 'apply');
 assert.equal(out.facts.family.markColumn, false);
 assert.equal(out.facts.family.markedRows, 0);
 assert.ok(out.facts.family.generationRows >= 0);
 assert.equal(out.filesPinned, true);
 const done = await status(migrated(91));
 assert.equal(done.plan[91].decision, 'already_at_target');
 assert.equal(done.facts.family.markColumn, true);
 assert.equal(done.facts.family.markedRows, 0);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(90);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 91);
 assert.equal(hasColumn(file), true);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_generation WHERE discovery_replayed_at IS NOT NULL')[0].n, 0, 'the operator writes no mark');
 await stop(run(d1Standin(file)), 'start_mismatch');
}

{
 const file = migrated(90);
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 89})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 90})), 'target_invalid');
 assert.equal(version(file), 90);
 assert.equal(hasColumn(file), false);
}

{
 const file = migrated(89);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 89);
}

{
 const file = migrated(90);
 exec(file, 'ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT;');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), error.reason);
 assert.equal(version(file), 90);
}

{
 const file = migrated(90);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 90);
 assert.equal(hasColumn(file), false);
}
{
 const file = migrated(90);
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 91);
}


// A populated v90: generation rows, the pin and a Discovery slot survive; the apply writes no mark and backfills nothing. A mark written afterwards (Discovery, under its lease) is not an apply effect.
{
 const file = migrated(90);
 exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-a','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z'),('run-b','published','2026-12-21T00:00:00Z','x','2026-12-21T00:00:00Z');`);
 const before = sql(file, 'SELECT programme_run_id, phase, published_at, payload_sha256, created_at FROM published_epg_generation ORDER BY programme_run_id');
 const out = await run(d1Standin(file));
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.deepEqual(sql(file, 'SELECT programme_run_id, phase, published_at, payload_sha256, created_at FROM published_epg_generation ORDER BY programme_run_id'), before, 'rows preserved');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_generation WHERE discovery_replayed_at IS NOT NULL')[0].n, 0, 'no backfill, no mark');
 exec(file, "UPDATE published_epg_generation SET discovery_replayed_at='2026-12-21T14:00:00Z' WHERE programme_run_id='run-a';");
 const later = await status(file);
 assert.equal(later.plan[91].decision, 'already_at_target');
 assert.equal(later.facts.family.markedRows, 1, 'a natural mark is read back, not refused');
 assert.equal(later.chain.verified, true, JSON.stringify(later.chain));
}
// A natural mark cannot exist before the column: a database that already carries one (partial schema) is refused before any write.
{
 const file = migrated(90);
 exec(file, 'ALTER TABLE published_epg_generation ADD COLUMN discovery_replayed_at TEXT;');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error && ['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), String(error && error.reason));
 assert.equal(version(file), 90);
}

console.log('d1-migration-window-v90 ok');
