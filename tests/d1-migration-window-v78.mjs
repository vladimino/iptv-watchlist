import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-898: the v78 window of the existing migration operator (0079 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV78Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-15T11:30:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v78', through: 79, start: 78, manifestSha256: Op.v78ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v78'}});
const T = '2026-12-15T11:30:00.000Z';
const seed = file => sql(file, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1',2,'tmdb:1','Alpha','${T}');`);

{
 const item = Op.V78_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0079_person_portrait_source.sql');
 assert.equal(serialize(buildV78Reference()), fs.readFileSync(Op.V78_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v78', '--apply', '--through', '79', '--start', '78', '--confirm', 'apply', '--manifest-sha256', Op.v78ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v78');
}

{
 const file = migrated(78);
 seed(file);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 78);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[79].decision, 'apply');
 assert.equal(out.facts.tableSql, null);
 assert.equal(out.facts.portraitRows, null);
 assert.equal(out.facts.objectCount, 0);
 assert.deepEqual(out.facts.marker, {mode: 'r2', cutover: 'open', generation: 0});
 assert.equal(out.facts.personScopeActive, 0);
 assert.equal(out.facts.discoveryNonNull, undefined);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 const done = await status(migrated(79));
 assert.equal(done.plan[79].decision, 'already_at_target');
 assert.match(done.facts.tableSql, /person_portrait_source/);
 assert.equal(done.facts.portraitRows, 0);
 assert.equal(done.facts.objectCount, 8);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(78);
 seed(file);
 const before = sql(file, 'SELECT id, original_title FROM film ORDER BY id');
 const marker = sql(file, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 79);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM person_portrait_source')[0].n, 0);
 assert.deepEqual(sql(file, 'SELECT id, original_title FROM film ORDER BY id'), before);
 assert.deepEqual(sql(file, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1'), marker);
 assert.deepEqual(out.after.beforeImage.marker, {mode: 'r2', cutover: 'open', generation: 0});
 assert.equal(out.after.facts.personScopeActive, 0);
}

{
 const file = migrated(78);
 seed(file);
 const db = d1Standin(file);
 const wrapped = {prepare: text => db.prepare(text), async batch(statements) {
  sql(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:9',2,'Later','${T}');`);
  await db.batch(statements);
 }};
 const out = await run(wrapped);
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM film')[0].n, 2);
}

{
 const file = migrated(77);
 seed(file);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 77);
}

{
 const file = migrated(78);
 seed(file);
 sql(file, 'CREATE TRIGGER person_portrait_source_immutable BEFORE UPDATE ON film FOR EACH ROW BEGIN SELECT 1; END;');
 const out = await status(file);
 assert.equal(out.chain.verified, false);
 assert.equal(out.plan[79].decision, 'predecessor_unverified');
 await stop(run(d1Standin(file)), 'predecessor_unverified');
 assert.equal(version(file), 78);
 assert.equal(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='person_portrait_source'")[0].n, 0);
}

{
 const file = migrated(78);
 seed(file);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 78);
}

{
 const file = migrated(78);
 seed(file);
 sql(file, "INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'2026-12-15T11:30:00.000Z');");
 const out = await status(file);
 assert.equal(out.plan[79].decision, 'baseline_not_inert');
 await stop(run(d1Standin(file)), 'baseline_not_inert');
 assert.equal(version(file), 78);
}

{
 const file = migrated(78);
 seed(file);
 const db = d1Standin(file);
 const drifted = {prepare: text => db.prepare(text), async batch(statements) {
  await db.batch(statements);
  sql(file, "UPDATE film_person_baseline SET state='loading', reference='t', updated_at='2026-12-15T11:30:00.000Z' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1");
 }};
 await stop(run(drifted), 'landed_invariant_failed');
 assert.equal(version(file), 79);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM person_portrait_source')[0].n, 0);
}
