import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-738: the v87 window of the existing migration operator (0088, the inert Catalog Enrichment episode schema).
// Offline scratch sqlite. No production apply. Number 0088 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO. AIR-739 is not this window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV87Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-20T20:30:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v87', through: 88, start: 87, manifestSha256: Op.v87ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v87'}});
const argvOf = (over = []) => ['node', 'op', '--target', 'iptv', '--window', 'v87', '--apply', '--through', '88', '--start', '87', '--confirm', 'apply', '--manifest-sha256', Op.v87ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const ADDED = ['catalog_enrichment_episode', 'catalog_enrichment_tick_gen', 'catalog_enrichment_episode_open', 'catalog_enrichment_episode_owed', 'catalog_enrichment_episode_sealed', 'catalog_enrichment_episode_keep'];
const present = file => sql(file, "SELECT name FROM sqlite_master WHERE name IN ('" + ADDED.join("','") + "') ORDER BY name").map(row => row.name);
const ticks = file => sql(file, 'SELECT tick_id, state, counts_json, delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id');
const episodeCount = file => Number(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='catalog_enrichment_episode'")[0].n ? sql(file, 'SELECT COUNT(*) AS n FROM catalog_enrichment_episode')[0].n : 0);

function populatedV87() {
 const file = migrated(87);
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts)
VALUES ('ce-v87-1','2026-12-20T10:00:00.000Z','2026-12-20T10:01:00.000Z','finished','{}',0),
       ('ce-v87-2','2026-12-20T11:00:00.000Z','2026-12-20T11:01:00.000Z','stopped','{}',1)`);
 return file;
}

{
 const item = Op.V87_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0088_catalog_enrichment_episode.sql');
 assert.equal(serialize(buildV87Reference()), fs.readFileSync(Op.V87_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v87');
 assert.match(bytes.toString('utf8'), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(bytes.toString('utf8'), /SET version = 88[\s\S]*WHERE id = 1 AND version = 87;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 13, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[12], /^UPDATE schema_contract/);
}

{
 const file = populatedV87();
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 87);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[88].decision, 'apply');
 assert.equal(out.facts.family.objectsPresent, false);
 assert.equal(out.facts.family.objectsGone, true);
 assert.equal(out.facts.family.episodeRows, 0);
 assert.equal(out.facts.family.carrierRows.catalog_enrichment_tick, 2);
 assert.equal(out.facts.family.pendingDue, true);
 assert.equal(out.facts.family.pendingDueCovered, false);
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(88));
 assert.equal(done.plan[88].decision, 'already_at_target');
 assert.equal(done.facts.family.objectsPresent, true);
 assert.equal(done.facts.family.episodeRows, 0);
 assert.equal(done.facts.family.pendingDueCovered, true);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = populatedV87();
 const rows = ticks(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(out.applied.length, 1);
 assert.equal(version(file), 88);
 assert.deepEqual(ticks(file), rows);
 assert.equal(episodeCount(file), 0);
 assert.deepEqual(present(file), ADDED.slice().sort());
 await stop(run(d1Standin(file)), 'start_mismatch');
}

{
 const file = populatedV87();
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts)
VALUES ('ce-v87-extra','2026-12-20T12:00:00.000Z','2026-12-20T12:01:00.000Z','finished','{}',0)`);
 const rows = ticks(file);
 const out = await run(d1Standin(file));
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 88);
 assert.deepEqual(ticks(file), rows, 'concurrent ticks are a fact, not a stop');
 assert.equal(episodeCount(file), 0);
}

{
 const file = populatedV87();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 86})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 87})), 'target_invalid');
 assert.equal(version(file), 87);
 assert.deepEqual(present(file), []);
}
{
 const file = migrated(86);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 86);
}

{
 const file = populatedV87();
 exec(file, 'ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), error.reason);
 assert.equal(version(file), 87);
}

{
 const file = populatedV87();
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 87);
 assert.deepEqual(present(file), []);
}
{
 const file = populatedV87();
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 88);
 assert.equal(episodeCount(file), 0);
}
{
 const file = populatedV87();
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf(), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
}

console.log('d1-migration-window-v87 ok');
