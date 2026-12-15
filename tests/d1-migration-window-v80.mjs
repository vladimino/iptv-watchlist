// AIR-946: the v80 window of the existing migration operator (0081 only). Offline scratch sqlite. No production apply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV80Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-15T16:10:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v80', through: 81, start: 80, manifestSha256: Op.v80ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v80'}});

{
 const item = Op.V80_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0081_published_epg_stage_live_claim.sql');
 assert.equal(serialize(buildV80Reference()), fs.readFileSync(Op.V80_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()]).params.window, 'v80');
 const create = bytes.toString('utf8').split('\n').find(line => line.startsWith('CREATE INDEX'));
 const staged = fs.readFileSync('migrations/staged/published-epg-stage-live-claim.sql', 'utf8').split('\n').find(line => line.startsWith('CREATE INDEX'));
 assert.equal(create, staged);
}

{
 const file = migrated(80);
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 80);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[81].decision, 'apply');
 assert.equal(out.facts.indexSql, null);
 assert.equal(out.facts.stageCount, 0);
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 const done = await status(migrated(81));
 assert.equal(done.plan[81].decision, 'already_at_target');
 assert.match(done.facts.indexSql, /published_epg_stage_live_claim/);
 assert.equal(done.facts.queryPlan.kind, 'epg_publication_window');
 assert.equal(done.facts.queryPlan.seeks, 1, JSON.stringify(done.facts.queryPlan.plans));
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

{
 const file = migrated(80);
 const before = sql(file, 'SELECT * FROM published_epg_stage ORDER BY programme_run_id');
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 81);
 assert.deepEqual(sql(file, 'SELECT * FROM published_epg_stage ORDER BY programme_run_id'), before);
}

{
 const file = migrated(80);
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 assert.equal(version(file), 80);
 assert.equal(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='published_epg_stage_live_claim'")[0].n, 0);
}

{
 const file = migrated(79);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 79);
}

{
 const file = migrated(80);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 80);
 assert.equal(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='published_epg_stage_live_claim'")[0].n, 0);
}

{
 const file = migrated(80);
 const T = '2026-12-15T16:10:00.000Z';
 const sha = 'e'.repeat(64);
 const insert = claim => `INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('s${claim}','s${claim}','published','${sha}','loading','tok',NULL,1,${claim},1,0,0,0,'${T}','${T}')`;
 sql(file, insert(1));
 const db = d1Standin(file);
 const unexplained = {prepare: text => db.prepare(text), async batch(statements) {
  await db.batch(statements);
  sql(file, insert(2));
 }};
 const error = await stop(run(unexplained), 'stage_count_unexplained');
 assert.equal(error.details.fileOutcome, 'landed');
 assert.equal(error.details.retry, false);
 assert.equal(version(file), 81);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_stage')[0].n, 2);
}

{
 const file = migrated(80);
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(d1Standin(file)), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 0);
 assert.equal(result.landing, 'landed');
 assert.equal(result.bookmarks.before81.bookmark, 'before');
 assert.equal(version(file), 81);
}
