import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
 assert.equal(result.beforeImage.schemaVersion, 80);
 assert.equal(result.beforeImage.indexSql, null);
 assert.equal(result.beforeImage.stageCount, 0);
 assert.equal(result.after.schemaVersion, 81);
 assert.equal(result.after.beforeImage.schemaVersion, 81);
 assert.equal(result.after.facts.stageCount, 0);
 assert.equal(version(file), 81);
}

function stageRows(file, count) {
 const T = '2026-12-15T16:10:00.000Z', sha = 'a'.repeat(64);
 const values = [];
 for (let i = 1; i <= count; i++) values.push(`('s${i}','s${i}','published','${sha}','loading','tok',NULL,1,${i},1,0,0,0,'${T}','${T}')`);
 sql(file, 'INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ' + values.join(','));
}

{
 const file = migrated(80);
 stageRows(file, 35);
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(d1Standin(file)), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 0);
 assert.equal(result.beforeImage.stageCount, 35);
 assert.equal(result.after.facts.queryPlan.seeks, 1);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM published_epg_stage')[0].n, 35);
}

{
 const file = migrated(80);
 stageRows(file, 35);
 let explains = 0;
 const db = d1Standin(file);
 const hooked = {prepare(text) {
  const prepared = db.prepare(text);
  return {bind() {
   const bound = prepared.bind();
   if (!/EXPLAIN QUERY PLAN/i.test(text)) return bound;
   return {...bound, async all() { explains++; if (explains > 2) return {results: [{detail: 'SCAN published_epg_stage'}]}; return bound.all(); }};
  }};
 }, batch: statements => db.batch(statements)};
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(hooked), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'landed_invariant_failed');
 assert.equal(result.writeState, 'committed');
 assert.equal(result.failedFileOutcome, 'landed');
 assert.equal(result.beforeImage.schemaVersion, 80);
 assert.equal(result.postState.facts.queryPlan.plans[0], 'SCAN published_epg_stage');
 assert.equal(version(file), 81);
}

{
 const file = migrated(80);
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(lost), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 0);
 assert.equal(result.writeState, 'committed');
 assert.equal(result.landing, 'landed');
 assert.equal(result.failedFileOutcome, undefined);
 assert.equal(result.beforeImage.schemaVersion, 80);
 assert.equal(result.after.schemaVersion, 81);
 assert.equal(version(file), 81);
}

{
 const file = migrated(80);
 let explains = 0;
 const db = d1Standin(file);
 const blind = {prepare(text) {
  if (/EXPLAIN QUERY PLAN/i.test(text) && ++explains > 2) throw new Error('unreadable');
  return db.prepare(text);
 }, batch: statements => db.batch(statements)};
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'landed_invariant_failed');
 assert.equal(result.writeState, 'committed');
 assert.equal(result.failedFileOutcome, 'landed');
 assert.equal(result.retry, false);
 assert.equal(db.calls.batches, 1);
 assert.equal(result.beforeImage.schemaVersion, 80);
 assert.equal(result.postState.schemaVersion, 81);
 assert.equal(result.postState.facts.queryPlan.error, 'plan_unreadable');
 assert.match(result.postState.facts.indexSql, /published_epg_stage_live_claim/);
 assert.equal(version(file), 81);
}

{
 const file = migrated(80);
 let explains = 0;
 const db = d1Standin(file);
 const scan = {prepare(text) {
  const prepared = db.prepare(text);
  return {bind() {
   const bound = prepared.bind();
   if (!/EXPLAIN QUERY PLAN/i.test(text)) return bound;
   return {...bound, async all() { explains++; if (explains > 2) return {results: [{detail: 'SCAN published_epg_stage USING INDEX published_epg_stage_live_claim'}]}; return bound.all(); }};
  }};
 }, batch: statements => db.batch(statements)};
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(scan), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'landed_invariant_failed');
 assert.equal(result.writeState, 'committed');
 assert.equal(result.retry, false);
 assert.equal(db.calls.batches, 1);
 assert.equal(result.postState.facts.queryPlan.seeks, 0);
 assert.equal(version(file), 81);
}

{
 const file = migrated(80);
 let batched = false;
 const db = d1Standin(file);
 const broken = {prepare(text) {
  if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural');
  return db.prepare(text);
 }, async batch(statements) { batched = true; return db.batch(statements); }};
 const argv = ['node', 'op', '--target', 'iptv', '--window', 'v80', '--apply', '--through', '81', '--start', '80', '--confirm', 'apply', '--manifest-sha256', Op.v80ManifestSha256(), '--operator-sha256', Op.operatorSha256()];
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv, deps: {binding: strict(broken), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
 assert.equal(result.writeState, 'unknown');
 assert.equal(result.failedFileOutcome, 'unknown');
 assert.equal(result.retry, false);
 assert.equal(db.calls.batches, 1);
 assert.equal(result.beforeImage.schemaVersion, 80);
}
