// AIR-944: the v77 window of the existing migration operator (0078 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV77Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const indexSql = file => { const rows = sql(file, "SELECT sql FROM sqlite_master WHERE name='film_discovery_order'"); return rows[0]?.sql || null; };
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v77', through: 78, start: 77, manifestSha256: Op.v77ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v77'}});
const T = '2026-12-14T18:00:00.000Z';
const seed = file => sql(file, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:tmdb:1',2,'tmdb:1','Alpha','${T}'),
 ('film:tmdb:2',2,'tmdb:2','Beta','${T}');`);

{
 const item = Op.V77_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0078_film_discovery_order.sql');
 assert.equal(Op.v77ManifestSha256(), '635dab9e900d4e052972ad7fd64e1a1be13ef4c2c2f5e9f75d54b593b5af7924');
 assert.equal(Op.v77ReferenceSha256(), '20709d0fca02e23967cb992e95688deee14fd0bb867537cbf34948834f175066');
 assert.equal(serialize(buildV77Reference()), fs.readFileSync(Op.V77_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v77', '--apply', '--through', '78', '--start', '77', '--confirm', 'apply', '--manifest-sha256', Op.v77ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v77');
}

{
 const file = migrated(77);
 seed(file);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 77);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[78].decision, 'apply');
 assert.equal(out.facts.indexSql, null);
 assert.equal(out.facts.discoveryNonNull, null);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 const done = await status(migrated(78));
 assert.equal(done.plan[78].decision, 'already_at_target');
 assert.match(done.facts.indexSql, /film_discovery_order/);
 assert.equal(done.facts.discoveryNonNull, 0);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(77);
 seed(file);
 const before = sql(file, "SELECT id, original_title FROM film ORDER BY id");
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 78);
 assert.match(indexSql(file), /film_discovery_order/);
 assert.deepEqual(sql(file, "SELECT id, original_title FROM film ORDER BY id"), before);
 assert.equal(sql(file, "SELECT COUNT(*) AS n FROM film WHERE discovered_at_ms IS NOT NULL OR discovery_source IS NOT NULL OR discovery_generation IS NOT NULL OR discovery_programme_run_id IS NOT NULL OR discovery_proof_digest IS NOT NULL")[0].n, 0);
}

{
 const file = migrated(77);
 seed(file);
 const db = d1Standin(file);
 const wrapped = {prepare: text => db.prepare(text), async batch(statements) {
  sql(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:9',2,'Later','${T}');`);
  await db.batch(statements);
 }};
 const out = await run(wrapped);
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold', 'a film inserted during the batch is outside the rowid ceiling');
 assert.equal(sql(file, "SELECT original_title FROM film WHERE id='film:tmdb:1'")[0].original_title, 'Alpha');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM film')[0].n, 3);
}

{
 const file = migrated(77);
 seed(file);
 const db = d1Standin(file);
 const rewritten = {prepare: text => db.prepare(text), async batch(statements) {
  sql(file, "UPDATE film SET original_title='Changed' WHERE id='film:tmdb:1'");
  await db.batch(statements);
 }};
 const failed = await stop(run(rewritten), 'landed_invariant_failed');
 assert.equal(failed.details.landing, 'landed');
 assert.ok(failed.details.problems.includes('existing_rows'));
 assert.equal(version(file), 78);
}

{
 const file = migrated(77);
 seed(file);
 const db = d1Standin(file);
 const refused = await stop(run({prepare: text => db.prepare(text), async batch(statements) {
  try { await db.batch([...statements, db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]); }
  catch (error) { throw new D1Error('statement', String(error.message)); }
 }}), 'statement_failed');
 assert.equal(refused.details.landing, 'not_landed');
 assert.equal(version(file), 77);
 assert.equal(indexSql(file), null);
 assert.equal(sql(file, "SELECT original_title FROM film WHERE id='film:tmdb:1'")[0].original_title, 'Alpha');
}

{
 const file = migrated(77);
 seed(file);
 const db = d1Standin(file);
 const uncertain = await stop(run({prepare: text => db.prepare(text), async batch() {
  sql(file, 'ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER');
  throw new Error('lost');
 }}), 'write_uncertain');
 assert.equal(uncertain.details.landing, 'unknown');
 assert.equal(version(file), 77);
 assert.equal(indexSql(file), null);
}

{
 const file = migrated(78);
 const state = await Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v77'}});
 const altered = {...state, schemaVersion: 78, contract: [{id: 1, version: 78, kind: 'integer'}], master: state.facts ? undefined : undefined};
 const binding = d1Standin(file);
 const read = await (async () => {
  const rows = sql(file, "SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  return rows;
 })();
 const fake = {
  schemaVersion: 78,
  contract: [{id: 1, version: 78, kind: 'integer'}],
  master: read.map(row => row.name === 'film' ? {...row, sql: String(row.sql).replace('discovered_at_ms INTEGER', 'discovered_at_ms TEXT')} : row),
  windowFacts: {indexSql: 'present', discoveryNonNull: 0, cohortDigest: 'aa'.repeat(32), maxRowid: 1},
 };
 const report = Op.chainReportV77(fake);
 assert.equal(report.verified, false);
 assert.ok(report.changed.some(name => name.includes('film')), JSON.stringify(report));
 void binding;
 void altered;
}

console.log('d1-migration-window-v77: ok');
