// AIR-764: the v79 window of the existing migration operator (0080 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV79Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-15T12:45:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v79', through: 80, start: 79, manifestSha256: Op.v79ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v79'}});

{
 const item = Op.V79_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0080_film_person_credit_record_rank.sql');
 assert.equal(serialize(buildV79Reference()), fs.readFileSync(Op.V79_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v79', '--apply', '--through', '80', '--start', '79', '--confirm', 'apply', '--manifest-sha256', Op.v79ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v79');
}

{
 const file = migrated(79);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 79);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[80].decision, 'apply');
 assert.equal(out.facts.indexSql, null);
 assert.equal(out.facts.creditCount, 0);
 assert.deepEqual(out.facts.marker, {mode: 'r2', cutover: 'open', generation: 0});
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 const done = await status(migrated(80));
 assert.equal(done.plan[80].decision, 'already_at_target');
 assert.match(done.facts.indexSql, /film_person_credit_record_by_rank/);
 assert.equal(done.facts.queryPlan.seeks, 4, JSON.stringify(done.facts.queryPlan.plans));
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(79);
 const before = sql(file, 'SELECT COUNT(*) AS n FROM film_person_credit_record');
 const marker = sql(file, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 80);
 assert.deepEqual(sql(file, 'SELECT COUNT(*) AS n FROM film_person_credit_record'), before);
 assert.deepEqual(sql(file, 'SELECT mode, cutover, generation FROM film_person_authority WHERE id=1'), marker);
 assert.equal(out.problems.length, 0);
}

{
 const file = migrated(79);
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 assert.equal(version(file), 79);
}

{
 const file = migrated(78);
 await stop(run(d1Standin(file)), 'predecessor');
 assert.equal(version(file), 78);
}

{
 const file = migrated(79);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 79);
}

{
 const file = migrated(79);
 const db = d1Standin(file);
 const concurrent = {prepare: text => db.prepare(text), async batch(statements) {
  sql(file, "INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:9', 2, 'tmdb:9', 'Later', '2026-12-15T12:45:00.000Z');");
  await db.batch(statements);
 }};
 const out = await run(concurrent);
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold', 'a film outside the credit table is not a credit-count explanation');
 assert.equal(version(file), 80);
}

{
 const file = migrated(79);
 const T = '2026-12-15T12:45:00.000Z';
 sql(file, `UPDATE film_person_baseline SET state='loading', reference='t', updated_at='${T}' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared', generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1', generation=2 WHERE id=1;`);
 sql(file, `INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:1', 2, 'tmdb:1', 'Alpha', '${T}');`);
 sql(file, `INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('person:tmdb_actor/62', 'tmdb_actor/62', 1, '${T}');`);
 sql(file, `INSERT INTO person_record (record_id, person_id, source, created_at, updated_at) VALUES ('person:tmdb_actor/62', 'person:tmdb_actor/62', 'tmdb', '${T}', '${T}');`);
 sql(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1','person:tmdb_actor/62','person:tmdb_actor/62','actor','legacy',0,'${T}');`);
 const db = d1Standin(file);
 const unexplained = {prepare: text => db.prepare(text), async batch(statements) {
  await db.batch(statements);
  sql(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1','person:tmdb_actor/62','person:tmdb_actor/62','actor','tmdb',1,'${T}');`);
 }};
 const error = await stop(run(unexplained), 'credit_count_unexplained');
 assert.equal(error.details.retry, false);
 assert.equal(version(file), 80);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM film_person_credit_record')[0].n, 2);
}
