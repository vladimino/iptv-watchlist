import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 E1.2: the v81 window of the existing migration operator (0082, the Events write-admission carrier). Offline scratch sqlite. No production apply. The Product Owner assigned the number 0082 on 16 Dec 2026.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {EVENTS, EVENT_TABLES, rowsOf} from './events-0074-fixture.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import * as Authority from '../src/event-authority.js';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV81Reference, serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW = Date.parse('2026-12-15T21:00:00.000Z');
const at = ms => () => ms;
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details || {}).slice(0, 800)); return error; } assert.fail('expected ' + reason); };
const params = (over = {}) => ({window: 'v81', through: 82, start: 81, manifestSha256: Op.v81ManifestSha256(), operatorSha256: Op.operatorSha256(), ...over});
const strict = db => ({...db, prepare: sqlText => ({bind: (...bound) => { if (bound.length) throw new Error('window_binds_no_parameters'); return db.prepare(sqlText).bind(); }})});
const run = (binding, p = params(), {ctx = {track(){}}, clock = at(NOW)} = {}) => Op.execute('apply', {binding: strict(binding), ctx, params: p, clock});
const status = file => Op.execute('status', {binding: strict(d1Standin(file)), clock: at(NOW), params: {window: 'v81'}});
const argvOf = over => ['node', 'op', '--target', 'iptv', '--window', 'v81', '--apply', '--through', '82', '--start', '81', '--confirm', 'apply', '--manifest-sha256', Op.v81ManifestSha256(), '--operator-sha256', Op.operatorSha256(), ...over];
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
const CARRIER_OBJECTS = ['event_write_admission', 'event_write_admission_keep', 'event_write_admission_no_second', 'event_write_inflight'];
const carrierObjects = file => sql(file, "SELECT name FROM sqlite_master WHERE name IN ('event_write_admission','event_write_inflight','event_write_admission_keep','event_write_admission_no_second') ORDER BY name").map(row => row.name);
// A complete v81 whose Events authority is the production pre-C2 state (r2, generation 0) and which holds Events published by the REAL shared publisher on a donor chain (exact rows are compared, not counts).
async function populatedV81() {
 const donor = migratedD1(81);
 for (const event of EVENTS) await Store.publishEvent({DB: d1Standin(donor)}, event);
 const file = migrated(81);
 exec(file, "ATTACH '" + donor + "' AS donor;\n" + EVENT_TABLES.filter(name => name !== 'event_assert').map(name => 'INSERT INTO ' + name + ' SELECT * FROM donor.' + name + ';').join('\n') + '\nDETACH donor;\n');
 return file;
}

// ---- pins, derivation from the staged carrier, reference ----
{
 const item = Op.V81_MANIFEST[0], bytes = fs.readFileSync(item.file);
 assert.equal(item.file, 'migrations/0082_event_write_admission.sql');
 assert.equal(serialize(buildV81Reference()), fs.readFileSync(Op.V81_REFERENCE_FILE, 'utf8'));
 assert.equal(Op.filePinned(item, bytes), true);
 assert.equal(Op.parseArgs(argvOf([])).params.window, 'v81');
 // The numbered statements are the guard, the staged carrier with comments removed byte for byte, and the bump; nothing else, nothing reordered.
 const staged = fs.readFileSync('migrations/staged/event-write-admission.sql', 'utf8').split('\n').filter(line => !line.startsWith('--')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
 const numbered = bytes.toString('utf8');
 const first = numbered.indexOf('CREATE TABLE IF NOT EXISTS event_write_admission'), last = numbered.indexOf('UPDATE schema_contract');
 assert.ok(first > 0 && last > first);
 assert.equal(numbered.slice(first, last).trim(), staged);
 assert.match(numbered.slice(0, first), /INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
 assert.match(numbered.slice(last), /SET version = 82[\s\S]*WHERE id = 1 AND version = 81;\s*$/);
 const statements = Op.stepStatements(item, bytes);
 assert.equal(statements.length, 7, statements.map(text => text.slice(0, 40)).join(' | '));
}

// ---- status: the plan, the pinned facts, nothing written ----
{
 const file = migrated(81);
 const before = sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n;
 const out = await status(file);
 assert.equal(out.writes, false);
 assert.equal(out.schemaVersion, 81);
 assert.equal(out.chain.verified, true, JSON.stringify(out.chain));
 assert.equal(out.plan[82].decision, 'apply');
 assert.equal(out.facts.carrier.installed, false);
 assert.deepEqual(out.facts.carrier.objects, []);
 assert.deepEqual(out.facts.marker, {mode: 'r2', generation: 0, switchedAt: null});
 assert.equal(out.filesPinned, true);
 assert.equal(out.target.uuid, '3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb');
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM sqlite_master')[0].n, before);
 const done = await status(migrated(82));
 assert.equal(done.plan[82].decision, 'already_at_target');
 assert.equal(done.facts.carrier.installed, true);
 assert.deepEqual(done.facts.carrier.admission, {id: 1, closed: 0, changedAt: '1970-01-01T00:00:00.000Z', reason: 'initial'});
 assert.equal(done.facts.carrier.inflight, 0);
 assert.equal(done.chain.verified, true, JSON.stringify(done.chain));
}

// ---- the apply on a populated v81: exact rows preserved, carrier open and empty ----
{
 const file = await populatedV81();
 const before = rowsOf(file);
 assert.ok(before.event_record.length >= 2);
 const out = await run(d1Standin(file));
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(out.invariants, 'hold');
 assert.equal(version(file), 82);
 assert.deepEqual(rowsOf(file), before);
 assert.deepEqual(carrierObjects(file), CARRIER_OBJECTS);
 assert.deepEqual(sql(file, 'SELECT id, closed, changed_at, reason FROM event_write_admission'), [{id: 1, closed: 0, changed_at: '1970-01-01T00:00:00.000Z', reason: 'initial'}]);
 assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM event_write_inflight')[0].n, 0);
 assert.deepEqual(sql(file, 'SELECT mode, generation FROM event_authority'), [{mode: 'r2', generation: 0}]);
 // the carrier is a control, not a routing state: one row, never deleted, never a second
 assert.throws(() => exec(file, 'DELETE FROM event_write_admission;'), /event_write_admission_keep/);
 assert.throws(() => exec(file, "INSERT INTO event_write_admission (id, closed, changed_at) VALUES (2, 0, 'x');"), /CHECK|event_write_admission_no_second/);
 assert.throws(() => exec(file, "UPDATE event_write_admission SET closed = 2;"), /CHECK/);
 // a repeated apply is refused and changes nothing
 await stop(run(d1Standin(file)), 'start_mismatch');
 assert.deepEqual(rowsOf(file), before);
 assert.equal(version(file), 82);
}

// ---- refusals before any write ----
{
 const file = migrated(81);
 await stop(run(d1Standin(file), params({manifestSha256: '0'.repeat(64)})), 'manifest_sha256_mismatch');
 await stop(run(d1Standin(file), params({operatorSha256: '0'.repeat(64)})), 'operator_sha256_mismatch');
 await stop(run(d1Standin(file), params({start: 80})), 'start_mismatch');
 await stop(run(d1Standin(file), params({through: 83})), 'target_invalid');
 assert.equal(version(file), 81);
 assert.deepEqual(carrierObjects(file), []);
}
{
 const file = migrated(80);
 await stop(run(d1Standin(file)), 'schema_unexpected');
 assert.equal(version(file), 80);
}
for (const name of CARRIER_OBJECTS) { // a partial carrier is refused whole, not completed
 const file = migrated(81);
 exec(file, name.endsWith('_keep') || name.endsWith('_no_second') ? 'CREATE TABLE IF NOT EXISTS event_write_admission (id INTEGER PRIMARY KEY CHECK (id = 1), closed INTEGER NOT NULL CHECK (closed IN (0, 1)), changed_at TEXT NOT NULL, reason TEXT);\n' + (name.endsWith('_keep') ? "CREATE TRIGGER event_write_admission_keep BEFORE DELETE ON event_write_admission FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'x'); END;" : "CREATE TRIGGER event_write_admission_no_second BEFORE INSERT ON event_write_admission FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'x'); END;") : name === 'event_write_admission' ? 'CREATE TABLE event_write_admission (id INTEGER PRIMARY KEY);' : 'CREATE TABLE event_write_inflight (token TEXT PRIMARY KEY);');
 const objectsBefore = carrierObjects(file);
 const error = await run(d1Standin(file)).then(() => null, e => e);
 assert.ok(error, name);
 assert.ok(['partial_schema', 'predecessor_unverified', 'state_unreadable'].includes(error.reason), name + ' ' + error.reason);
 assert.equal(version(file), 81, name);
 assert.deepEqual(carrierObjects(file), objectsBefore, name);
}

// ---- the numbered file's own guard, run raw: it refuses wrong predecessors and leaves nothing ----
{
 const numbered = fs.readFileSync('migrations/0082_event_write_admission.sql', 'utf8');
 for (const [label, prepare] of [
  ['version 80', () => migrated(80)],
  ['version 82 already', () => migrated(82)],
  ['event_authority missing', () => { const f = migrated(81); exec(f, 'PRAGMA foreign_keys=OFF; DROP TABLE event_authority;'); return f; }],
  ['a second contract row', () => { const f = migrated(81); exec(f, "DROP TRIGGER IF EXISTS schema_contract_no_downgrade;"); return f; }],
 ]) {
  const file = prepare();
  const versionBefore = version(file);
  const result = sqliteSync(['-bail', file], {input: numbered, encoding: 'utf8'});
  assert.notEqual(result.status, 0, label);
  assert.equal(version(file), versionBefore, label);
  if (label !== 'version 82 already') assert.deepEqual(carrierObjects(file), [], label);
 }
}

// ---- atomicity and uncertain outcomes ----
{
 const file = migrated(81);
 const db = d1Standin(file);
 const broken = {prepare: text => db.prepare(text), async batch() { throw new D1Error('statement', 'injected'); }};
 await stop(run(broken), 'statement_failed');
 assert.equal(version(file), 81);
 assert.deepEqual(carrierObjects(file), []);
}
{
 // a failure inside the batch after the carrier statements and before the bump leaves neither the carrier nor version 82
 const file = migrated(81);
 const numbered = fs.readFileSync('migrations/0082_event_write_admission.sql', 'utf8');
 const faulty = numbered.replace("SET version = 82,", "SET version = 82, id = 7,").replace(/note = 'Schema v82[^']*'/, "note = NULL");
 const result = sqliteSync(['-bail', file], {input: 'BEGIN;\n' + faulty + '\nCOMMIT;', encoding: 'utf8'});
 assert.notEqual(result.status, 0);
 assert.equal(version(file), 81);
 assert.deepEqual(carrierObjects(file), []);
}
{
 const file = migrated(81);
 const db = d1Standin(file);
 const lost = {prepare: text => db.prepare(text), async batch(statements) { await db.batch(statements); throw new Error('lost'); }};
 const out = await run(lost);
 assert.equal(out.writeState, 'committed');
 assert.equal(out.landing, 'landed');
 assert.equal(version(file), 82);
}
// the authority marker changing between the plan read and the commit is committed and NOT accepted (never retried, never called a legal write)
for (const [label, mutate, reason] of [
 ['marker drift', file => sql(file, "UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-15T20:00:00.000Z' WHERE id=1"), 'landed_invariant_failed'],
]) {
 const file = await populatedV81();
 const db = d1Standin(file);
 const racing = {prepare: text => db.prepare(text), async batch(statements) { const result = await db.batch(statements); mutate(file); return result; }};
 const error = await stop(run(racing), reason);
 assert.equal(error.details.fileOutcome, 'landed', label);
 assert.equal(error.details.retry, false, label);
 assert.equal(version(file), 82, label);
}

{
 const file = migrated(81);
 let batched = false;
 const db = d1Standin(file);
 const blind = {prepare(text) { if (batched && /SELECT id, version/.test(text) && /schema_contract/.test(text)) throw new Error('structural'); return db.prepare(text); }, async batch(statements) { batched = true; return db.batch(statements); }};
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf([]), deps: {binding: strict(blind), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'write_uncertain');
 assert.equal(result.writeState, 'unknown');
 assert.equal(result.retry, false);
 assert.equal(db.calls.batches, 1);
}

// a normal legacy registration (the real withLegacyEventWrite SQL) commits between the DDL batch and the readback: the schema HAS landed, so this is a known landing that is not accepted with the specific problem, never write_uncertain, one batch, no retry, no release of the token
{
 const file = await populatedV81();
 const db = d1Standin(file);
 let release; const gate = new Promise(resolve => { release = resolve; });
 let running = null;
 const racing = {prepare: text => db.prepare(text), async batch(statements) {
  const result = await db.batch(statements);
  running = Authority.withLegacyEventWrite({DB: d1Standin(file)}, 'journal', () => gate);
  for (let i = 0; i < 200 && Number(sql(file, 'SELECT COUNT(*) AS n FROM event_write_inflight')[0].n) === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return result;
 }};
 const before = rowsOf(file);
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf([]), deps: {binding: strict(racing), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 3);
 assert.equal(result.reason, 'landed_invariant_failed');
 assert.equal(result.details.fileOutcome, 'landed');
 assert.deepEqual(result.details.problems, ['registry_nonempty']);
 assert.equal(result.details.retry, false);
 assert.equal(racing.calls?.batches ?? db.calls.batches, 1);
 assert.equal(version(file), 82);
 assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM event_write_inflight')[0].n), 1, 'the token is left alone: nothing releases it, closes admission or reapplies');
 assert.equal(Number(sql(file, 'SELECT closed FROM event_write_admission WHERE id=1')[0].closed), 0);
 release('put'); await running;
 assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM event_write_inflight')[0].n), 0);
 // a later read-only status observes the landed, open, empty carrier
 const later = await status(file);
 assert.equal(later.schemaVersion, 82);
 assert.equal(later.facts.carrier.inflight, 0);
 assert.deepEqual(rowsOf(file).event_record, before.event_record);
}

// ---- the real entry point, with the bookmark ----
{
 const file = await populatedV81();
 const before = rowsOf(file);
 const {exit, result} = await Op.runD1MigrationWindowProduction({argv: argvOf([]), deps: {binding: strict(d1Standin(file)), bookmark: async () => ({bookmark: 'before'})}, clock: at(NOW)});
 assert.equal(exit, 0);
 assert.equal(result.landing, 'landed');
 assert.equal(result.bookmarks.before82.bookmark, 'before');
 assert.equal(result.beforeImage.schemaVersion, 81);
 assert.equal(result.beforeImage.carrier.installed, false);
 assert.equal(result.after.schemaVersion, 82);
 assert.equal(result.after.facts.carrier.installed, true);
 assert.equal(result.after.facts.eventRecordCount, before.event_record.length);
 assert.deepEqual(rowsOf(file), before);
}


// ---- the classifier on real before/after reads: row-count drift, an opened/closed carrier or a registered token is never accepted ----
{
 const file = await populatedV81();
 const binding = strict(d1Standin(file));
 const before = await Op.readV81(binding);
 await run(d1Standin(file));
 const after = await Op.readV81(binding);
 const item = Op.V81_MANIFEST[0];
 const clone = value => JSON.parse(JSON.stringify(value));
 assert.deepEqual(Op.classifyV81(before, after, item), {landing: 'landed', invariants: 'hold', problems: []});
 const grown = clone(after); grown.windowFacts.eventRecordCount += 1;
 assert.deepEqual(Op.classifyV81(before, grown, item).problems, ['event_rows_changed']);
 const staged = clone(after); staged.windowFacts.eventStageCount += 1;
 assert.deepEqual(Op.classifyV81(before, staged, item).problems, ['event_rows_changed']);
 const drift = clone(after); drift.windowFacts.marker.generation = 1;
 assert.deepEqual(Op.classifyV81(before, drift, item).problems, ['marker_drift']);
 const blind = clone(after); blind.windowFacts.eventRecordReadable = false;
 assert.deepEqual(Op.classifyV81(before, blind, item).problems, ['event_count_unreadable']);
 for (const [mutate, expected] of [
  [c => { c.admission.closed = 1; }, ['admission_not_open']],
  [c => { c.inflight = 1; }, ['registry_nonempty']],
  [c => { c.admission.reason = 'x'; }, ['admission_not_initial']],
  [c => { c.admission.changedAt = '2026-12-15T00:00:00.000Z'; }, ['admission_not_initial']],
  [c => { c.admission = {rows: 2}; }, ['admission_unreadable']],
  [c => { c.inflight = null; }, ['registry_unreadable']],
 ]) {
  const odd = clone(after); mutate(odd.windowFacts.carrier);
  assert.deepEqual(Op.classifyV81(before, odd, item), {landing: 'landed', invariants: 'failed', problems: expected});
 }
 const unreadable = clone(after); unreadable.windowFacts.carrierReadable = false; unreadable.windowFacts.carrier = null;
 assert.deepEqual(Op.classifyV81(before, unreadable, item), {landing: 'landed', invariants: 'failed', problems: ['carrier_unreadable']});
 // only a schema landing that is not positively observed stays unknown
 const noChain = clone(after); noChain.chain.verified = false;
 assert.equal(Op.classifyV81(before, noChain, item).landing, 'unknown');
 const wrongVersion = clone(after); wrongVersion.schemaVersion = 80;
 assert.equal(Op.classifyV81(before, wrongVersion, item).landing, 'unknown');
 const notYet = Op.classifyV81(before, before, item);
 assert.deepEqual(notYet, {landing: 'not_landed', invariants: 'hold', problems: []});
}
console.log('d1-migration-window-v81 ok');
