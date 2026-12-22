import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-913: the v88 window of the existing migration operator (0089, nullable personal_sync_run.working_json).
// Offline scratch sqlite. No production apply. Number 0089 assigned by the Product Owner on 21 Dec 2026. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV88Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-21T00:40:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v88', through: 89, start: 88, manifestSha256: Op.v88ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v88'}});
const argvOf = (over = []) => ['node', 'op', '--target', 'iptv', '--window', 'v88', '--apply', '--through', '89', '--start', '88', '--confirm', 'apply', '--manifest-sha256', Op.v88ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const hasWorking = file => sql(file, "SELECT name FROM pragma_table_info('personal_sync_run') WHERE name='working_json'").length === 1;
const runCount = file => Number(sql(file, 'SELECT COUNT(*) AS n FROM personal_sync_run')[0].n);

function populatedV88() {
 const file = migrated(88);
 exec(file, `INSERT INTO personal_sync_run (run_id,state,phase,epoch,diary_pages_read,started_at,updated_at,rev) VALUES ('keep-run','error','done',0,0,'2026-12-21T00:00:00.000Z','2026-12-21T00:00:00.000Z',1);`);
 return file;
}

{
 const item = Op.V88_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0089_personal_sync_run_working.sql');
 assert.equal(serialize(buildV88Reference()), fs.readFileSync(Op.V88_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v88');
 assert.match(bytes.toString('utf8'), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(bytes.toString('utf8'), /SET version = 89[\s\S]*WHERE id = 1 AND version = 88;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 3, statements.map(text => text.slice(0, 40)).join(' | '));
}

{
 const file = populatedV88();
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 88);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[89].decision, 'apply');
 assert.equal(out.facts.family.workingJson, false);
 assert.equal(out.facts.family.syncRunRows, 1);
 assert.equal(out.filesPinned, true);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(89));
 assert.equal(done.plan[89].decision, 'already_at_target');
 assert.equal(done.facts.family.workingJson, true);
 assert.equal(done.facts.family.workingJsonFilled, 0);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = populatedV88();
 const rows = runCount(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(out.applied.length, 1);
 assert.equal(version(file), 89);
 assert.equal(hasWorking(file), true);
 assert.equal(runCount(file), rows);
 assert.equal(sql(file, "SELECT working_json FROM personal_sync_run WHERE run_id='keep-run'")[0].working_json, null);
 await stop(run(d1Standin(file)), 'start_mismatch');
}

{
 const file = populatedV88();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 87})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 88})), 'target_invalid');
 assert.equal(version(file), 88);
 assert.equal(hasWorking(file), false);
}

{
 const file = migrated(87);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 87);
}

{
 const file = populatedV88();
 exec(file, 'ALTER TABLE personal_sync_run ADD COLUMN working_json TEXT;');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), error.reason);
 assert.equal(version(file), 88);
}

{
 const file = populatedV88();
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 88);
 assert.equal(hasWorking(file), false);
}
{
 const file = populatedV88();
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 89);
 assert.equal(hasWorking(file), true);
}
{
 const file = populatedV88();
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf(), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
}

console.log('d1-migration-window-v88 ok');
