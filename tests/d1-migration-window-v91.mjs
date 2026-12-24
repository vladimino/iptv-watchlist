// AIR-982: the v91 window of the existing migration operator (0092, inert derived Person search index).
// Offline scratch sqlite. No production apply. Number 0092 assigned by the Product Owner on 22 Dec 2026. Assignment is not an apply GO.
// 0091 must already be applied before this window. This delivery applies nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV91Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-22T13:50:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v91', through: 92, start: 91, manifestSha256: Op.v91ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params()) => Op.execute('apply', {binding: strict(binding), ctx: {track() {}}, params: p, clock: at(NOW)});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v91'}});
const argv = ['node', 'op', '--target', 'iptv', '--window', 'v91', '--apply', '--through', '92', '--start', '91', '--confirm', 'apply', '--manifest-sha256', Op.v91ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const tables = file => sql(file, "SELECT name FROM sqlite_master WHERE name LIKE 'person_search%' ORDER BY name").map(r => r.name);
const ALL = ['person_search_sort', 'person_search_sort_order', 'person_search_state', 'person_search_term', 'person_search_term_by_person'];

{
  const item = Op.V91_MANIFEST[0], bytes = fs.readFileSync(item.file);
  assert.equal(item.file, 'migrations/0092_person_search_index.sql');
  assert.equal(serialize(buildV91Reference()), fs.readFileSync(Op.V91_REFERENCE_FILE, 'utf8'));
  assert.equal(Op.filePinned(item, bytes), true);
  assert.equal(Op.parseArgs(argv).params.window, 'v91');
  assert.equal(Op.stepStatements(item, bytes).length, 8);
}
{
  const out = await status(migrated(91));
  assert.equal(out.writes, false);
  assert.equal(out.schemaVersion, 91);
  assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
  assert.equal(out.plan[92].decision, 'apply');
  assert.equal(out.facts.family.objects, 0);
  assert.equal(out.filesPinned, true);
  const done = await status(migrated(92));
  assert.equal(done.plan[92].decision, 'already_at_target');
  assert.equal(done.facts.family.objects, 5);
  assert.equal(done.facts.family.markerClosed, 1);
  assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}
{
  const file = migrated(91);
  exec(file, "INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p1','role:p1',1,'2026-12-21T00:00:00.000Z');");
  const persons = sql(file, 'SELECT * FROM person ORDER BY id');
  const out = await run(d1Standin(file));
  assert.equal(out.writeState, 'committed');
  assert.equal(out.landing, 'landed');
  assert.equal(out.invariants, 'hold');
  assert.equal(version(file), 92);
  assert.deepEqual(tables(file), ALL);
  assert.deepEqual(sql(file, 'SELECT * FROM person_search_state'), [{id: 1, state: 'closed'}]);
  assert.deepEqual(sql(file, 'SELECT * FROM person ORDER BY id'), persons, 'rows preserved');
  await stop(run(d1Standin(file)), 'start_mismatch');
  // Units a writer maintains after the apply are read back, not refused; an opened marker is not the landed shape.
  exec(file, "INSERT INTO person_search_sort VALUES ('person:p1','a',0,0);");
  const later = await status(file);
  assert.equal(later.facts.family.sortRows, 1);
  assert.equal(later.chain.verified, true, JSON.stringify(later.chain));
}
{
  const file = migrated(91);
  await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
  await stop(run(d1Standin(file), params({start: 90})), 'start_mismatch');
  await stop(run(d1Standin(file), params({through: 91})), 'target_invalid');
  assert.equal(version(file), 91);
  assert.deepEqual(tables(file), []);
}
{
  const file = migrated(90);
  await stop(run(d1Standin(file)), 'schema_unexpected');
}
{
  const file = migrated(91);
  exec(file, 'CREATE TABLE person_search_state (id INTEGER PRIMARY KEY);');
  const error = await run(d1Standin(file)).then(() => null, e => e);
  assert.ok(error && ['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), String(error && error.reason));
  assert.equal(version(file), 91);
}
{
  const file = migrated(91);
  const db = d1Standin(file);
  await stop(run({prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }}), 'statement_failed');
  assert.equal(version(file), 91);
  assert.deepEqual(tables(file), []);
}
{
  const file = migrated(91);
  const db = d1Standin(file);
  const out = await run({prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }});
  assert.equal(out.landing, 'landed');
  assert.equal(version(file), 92);
}

console.log('d1-migration-window-v91 ok');
