import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-800: the v86 window of the existing migration operator (0087, the Events publication split DROP).
// Offline scratch sqlite. No production apply. Number 0087 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV86Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-20T18:24:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v86', through: 87, start: 86, manifestSha256: Op.v86ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v86'}});
const argvOf = (over = []) => ['node', 'op', '--target', 'iptv', '--window', 'v86', '--apply', '--through', '87', '--start', '86', '--confirm', 'apply', '--manifest-sha256', Op.v86ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const GONE = ['event_publication', 'event_publication_by_type', 'event_publication_insert_conflict', 'event_publication_no_update', 'event_publication_no_delete', 'letterboxd_slot_pub_mode_frozen', 'pub_mode_frozen_producer_outcome', 'catalog_enrichment_tick_pub_mode_frozen'];
const present = file => sql(file, "SELECT name FROM sqlite_master WHERE name IN ('" + GONE.join("','") + "') ORDER BY name").map(row => row.name);
const pubMode = (file, table) => Number(sql(file, "SELECT COUNT(*) AS n FROM pragma_table_info('" + table + "') WHERE name='pub_mode'")[0].n);
const ticks = file => sql(file, 'SELECT tick_id, state, counts_json, delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id');
const marker = file => sql(file, 'SELECT mode, generation, switched_at FROM event_authority WHERE id=1')[0];

function populatedV86() {
 const file = migrated(86);
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts)
VALUES ('ce-v86-1','2026-12-20T10:00:00.000Z','2026-12-20T10:01:00.000Z','finished','{}',0),
       ('ce-v86-2','2026-12-20T11:00:00.000Z','2026-12-20T11:01:00.000Z','stopped','{}',1)`);
 return file;
}

{
 const item = Op.V86_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0087_event_publication_split_retirement.sql');
 assert.equal(serialize(buildV86Reference()), fs.readFileSync(Op.V86_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v86');
 assert.match(bytes.toString('utf8'), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(bytes.toString('utf8'), /SET version = 87[\s\S]*WHERE id = 1 AND version = 86;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 9, statements.map(text => text.slice(0, 40)).join(' | '));
 assert.match(statements[0], /^INSERT INTO schema_contract/);
 assert.match(statements[8], /^UPDATE schema_contract/);
}

{
 const file = populatedV86();
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 86);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[87].decision, 'apply');
 assert.equal(out.facts.family.objectsPresent, true);
 assert.equal(out.facts.family.objectsGone, false);
 assert.equal(out.facts.family.publicationRows, 0);
 assert.equal(out.facts.family.publicationSequence, 0);
 assert.deepEqual(out.facts.family.pubModeNonNull, {letterboxd_slot: 0, canonical_producer_outcome: 0, catalog_enrichment_tick: 0});
 assert.equal(out.facts.family.carrierRows.catalog_enrichment_tick, 2);
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(87));
 assert.equal(done.plan[87].decision, 'already_at_target');
 assert.equal(done.facts.family.objectsGone, true);
 assert.equal(done.facts.family.pubMode.letterboxd_slot, false);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = populatedV86();
 const rows = ticks(file), mark = marker(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(out.applied.length, 1);
 assert.equal(version(file), 87);
 assert.deepEqual(ticks(file), rows);
 assert.deepEqual(marker(file), mark);
 assert.deepEqual(present(file), []);
 assert.equal(pubMode(file, 'letterboxd_slot'), 0);
 assert.equal(pubMode(file, 'canonical_producer_outcome'), 0);
 assert.equal(pubMode(file, 'catalog_enrichment_tick'), 0);
 await stop(run(d1Standin(file)), 'start_mismatch');
}

{
 const file = populatedV86();
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 85})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 86})), 'target_invalid');
 assert.equal(version(file), 86);
 assert.equal(present(file).length, GONE.length);
}
{
 const file = migrated(85);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 85);
}

{
 const file = populatedV86();
 exec(file, "INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('row','epg','2026-12-20T10:00:00.000Z','2026-12-20T10:00:00.000Z','events/pub/row.json')");
 await stop(run(d1Standin(file)), 'publication_family_not_empty');
 assert.equal(version(file), 86);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM event_publication')[0].n, 1);
}
{
 const file = populatedV86();
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts,pub_mode)
VALUES ('ce-mode-2','2026-12-20T12:00:00.000Z','2026-12-20T12:01:00.000Z','finished','{}',0,2)`);
 await stop(run(d1Standin(file)), 'publication_family_not_empty');
 assert.equal(version(file), 86);
}
{
 const file = populatedV86();
 exec(file, 'DROP TRIGGER event_publication_no_delete;');
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), error.reason);
 assert.equal(version(file), 86);
}

{
 const file = populatedV86();
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 86);
 assert.equal(present(file).length, GONE.length);
}
{
 const file = populatedV86();
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 87);
}
{
 const file = populatedV86();
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf(), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
}

console.log('d1-migration-window-v86 ok');
