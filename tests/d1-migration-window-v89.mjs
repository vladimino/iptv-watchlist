import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-913: the v89 window of the existing migration operator (0090, empty personal_import_chunk_candidates).
// Offline scratch sqlite. No production apply. Number 0090 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO.
// 0089 must already be applied before this window. This delivery does not apply either file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV89Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-21T00:40:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v89', through: 90, start: 89, manifestSha256: Op.v89ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v89'}});
const argvOf = (over = []) => ['node', 'op', '--target', 'iptv', '--window', 'v89', '--apply', '--through', '90', '--start', '89', '--confirm', 'apply', '--manifest-sha256', Op.v89ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const hasTable = file => sql(file, "SELECT name FROM sqlite_master WHERE type='table' AND name='personal_import_chunk_candidates'").length === 1;

{
 const item = Op.V89_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0090_personal_import_chunk_candidates.sql');
 assert.equal(serialize(buildV89Reference()), fs.readFileSync(Op.V89_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v89');
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
}

{
 const file = migrated(89);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 89);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[90].decision, 'apply');
 assert.equal(out.facts.family.candidatesTable, false);
 assert.equal(out.facts.family.workingJson, true);
 assert.equal(out.filesPinned, true);
 const done = await status(migrated(90));
 assert.equal(done.plan[90].decision, 'already_at_target');
 assert.equal(done.facts.family.candidatesTable, true);
 assert.equal(done.facts.family.candidateRows, 0);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(89);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 90);
 assert.equal(hasTable(file), true);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM personal_import_chunk_candidates')[0].n, 0);
 await stop(run(d1Standin(file)), 'start_mismatch');
}

{
 const file = migrated(89);
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 88})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 89})), 'target_invalid');
 assert.equal(version(file), 89);
 assert.equal(hasTable(file), false);
}

{
 const file = migrated(88);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 88);
}

{
 const file = migrated(89);
 exec(file, 'CREATE TABLE personal_import_chunk_candidates (archive_sha256 TEXT);');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), error.reason);
 assert.equal(version(file), 89);
}

{
 const file = migrated(89);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 89);
 assert.equal(hasTable(file), false);
}
{
 const file = migrated(89);
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 90);
}

console.log('d1-migration-window-v89 ok');
