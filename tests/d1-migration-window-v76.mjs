import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-946 O2b: the v76 window of the existing migration operator (0077 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV76Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const indexSql = file => { const rows = sql(file, "SELECT sql FROM sqlite_master WHERE name='catalog_enrichment_state_repair'"); return rows[0]?.sql || null; };
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 500)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v76', through: 77, start: 76, manifestSha256: Op.v76ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v76'}});
const T = '2026-11-26T10:00:00.000Z', FAR = '2099-01-01T00:00:00.000Z';
const seed = file => sql(file, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1',2,NULL,'A','${T}');
 INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,held,retry_at,due_since,updated_at,code_version)
 VALUES ('film:tmdb:1','core','tmdb',0,'deferred_repair','repairable',1,'${FAR}','${T}','${T}','old');`);

{
 const item = Op.V76_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0077_catalog_enrichment_repair_index.sql');
 assert.equal(Op.v76ManifestSha256(), 'aed2fd7565f37f3fd03496ed0a42bed5a57e6a8106a386db25f6b4e59618ed0e');
 assert.equal(Op.v76ReferenceSha256(), '170812e593a3cc38aeb08873258323edbd8ef1fc12d95bcc10bfff628315cba4');
 assert.equal(serialize(buildV76Reference()), fs.readFileSync(Op.V76_REFERENCE_FILE, 'utf8'));
 assert.equal(bytes.length > 0, true);
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v76', '--apply', '--through', '77', '--start', '76', '--confirm', 'apply', '--manifest-sha256', Op.v76ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v76');
}

{
 const file = migrated(76);
 seed(file);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 76);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[77].decision, 'apply');
 assert.equal(out.facts.repairIndex, null);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 const done = await status(migrated(77));
 assert.equal(done.plan[77].decision, 'already_at_target');
 assert.match(done.facts.repairIndex, /catalog_enrichment_state_repair/);
}

{
 const file = migrated(76);
 seed(file);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 77);
 assert.match(indexSql(file), /updated_at/);
 assert.equal(sql(file, "SELECT held, status FROM catalog_enrichment_state WHERE film_id='film:tmdb:1'")[0].held, 1);
}

{
 const file = migrated(76);
 seed(file);
 const db = d1Standin(file);
 const wrapped = {prepare: text => db.prepare(text), async batch(statements) {
  sql(file, `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,held,retry_at,due_since,updated_at) VALUES ('film:tmdb:1','localization','tmdb',0,'due',NULL,0,NULL,'${T}','${T}');`);
  await db.batch(statements);
 }};
 const out = await run(wrapped);
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold', 'a concurrent enrichment row does not fail the apply');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM catalog_enrichment_state')[0].n, 2);
}

{
 const file = migrated(76);
 seed(file);
 const db = d1Standin(file);
 const refused = await stop(run({prepare: text => db.prepare(text), async batch(statements) {
  try { await db.batch([...statements, db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]); }
  catch (error) { throw new D1Error('statement', String(error.message)); }
 }}), 'statement_failed');
 assert.equal(refused.details.landing, 'not_landed');
 assert.equal(version(file), 76);
 assert.equal(indexSql(file), null);
 assert.equal(sql(file, "SELECT COUNT(*) AS n FROM catalog_enrichment_state")[0].n, 1, 'a failed batch keeps the populated predecessor');
}

{
 const file = migrated(76);
 seed(file);
 const db = d1Standin(file);
 const uncertain = await stop(run({prepare: text => db.prepare(text), async batch() {
  sql(file, "CREATE INDEX catalog_enrichment_state_repair ON catalog_enrichment_state (part, source, updated_at) WHERE status = 'deferred_repair' AND failure_class = 'repairable' AND retry_at IS NOT NULL");
  throw new Error('lost');
 }}), 'write_uncertain');
 assert.equal(uncertain.details.landing, 'unknown');
 assert.equal(version(file), 76, 'version 76 with the index present is not treated as not landed');
 assert.ok(indexSql(file));
}

console.log('d1-migration-window-v76: ok');
