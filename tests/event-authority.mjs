// AIR-796 (ADR 0240 decision 8, H2 steps 6 and 10): the ONE Events authority marker and its routing contract (src/event-authority.js) on the REAL migrations, offline scratch sqlite only.
// Fixtures: legacy parity (absent marker and explicit r2), invalid / unavailable fail closed, the stale authority at commit, a missing marker at the current schema, a read-only database,
// archive hidden before the switch, every path kind (admission, replay, lifecycle mutation, direct) behind the same gate, and no dual writes across the switch.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1, switchEventsToD1, SWITCH_SQL} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Authority from '../src/event-authority.js';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';
import {recordPublication} from '../src/event-publication.js';

const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
const count = (file, table, where = '1=1') => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code = async promise => { try { await promise; return null; } catch (error) { return error.code || error.message; } };
const AT = '2026-12-05T10:00:00.000Z';
const slot = (over = {}) => ({
  id: 'slot-2026-12-05T1800-watchlist', type: 'watchlist', occurredAt: AT, details: {outcome: 'ok', added: 1, removed: 1},
  refs: [
    {role: 'added', ord: 0, sourceKind: 'letterboxd', sourceRef: 'abc', title: 'Один', year: 2001},
    {role: 'removed', ord: 0, sourceKind: 'letterboxd', sourceRef: 'ghi', title: 'Три', year: 2003},
  ], ...over,
});
const hour = phase => ({id: 'discovery-2026120510', type: 'discovery', occurredAt: AT, phase, details: {hour: '2026120510', phase}});
const env = file => ({DB: d1Standin(file)});

// ---- Pure routing ------------------------------------------------------------------------------------------------------------
assert.equal(Authority.EVENT_AUTHORITY_SCHEMA, 62);
assert.deepEqual([...Authority.EVENT_AUTHORITY_MODES], ['r2', 'd1'], 'two modes: no closed state and no universal hold');
assert.equal(Authority.eventRoute({mode: 'r2', proof: 'not_installed', generation: 0}), 'legacy');
assert.equal(Authority.eventRoute({mode: 'r2', proof: 'explicit_r2', generation: 0}), 'legacy');
assert.equal(Authority.eventRoute({mode: 'd1', proof: 'd1', generation: 1}), 'd1');
for (const bad of [null, undefined, {}, {mode: 'r2'}, {mode: 'd1', proof: 'explicit_r2', generation: 1}, {mode: 'd1', proof: 'd1', generation: 0}, {mode: 'closed', proof: 'closed', generation: 1}, {mode: 'r2', proof: 'd1', generation: 0}]) {
  assert.throws(() => Authority.eventRoute(bad), error => error.code === 'event_authority_unavailable', JSON.stringify(bad));
}
assert.equal(Authority.archiveVisible('legacy'), false, 'archive rows are hidden before the switch');
assert.equal(Authority.archiveVisible('d1'), true);

// ---- Legacy parity: the marker absent (below 0062) and explicit r2 -------------------------------------------------------------
for (const [label, file, proof] of [['absent (schema 61)', migrated(61), 'not_installed'], ['explicit r2 (schema 62)', migrated(62), 'explicit_r2']]) {
  const e = env(file);
  const authority = await Authority.readEventAuthority(e);
  assert.equal(authority.mode, 'r2', label); assert.equal(authority.proof, proof, label); assert.equal(authority.generation, 0, label);
  assert.equal(Authority.eventRoute(authority), 'legacy', label);
  assert.equal((await Authority.guardLegacyEventWrite(e)).proof, proof, label + ': the legacy guard passes');
  assert.ok((await Authority.eventRouteNow(e)).route === 'legacy', label);
  // The D1 publisher and every D1 reader refuse, with no write and no read of the Event tables.
  assert.equal(await code(Store.publishEvent(e, slot())), 'event_authority_legacy', label);
  assert.equal(await code(Store.planEventInsert(e, slot())), 'event_authority_legacy', label);
  for (const call of [() => Reader.readEventFeed(e), () => Reader.readEventsAfter(e, {after: 0}), () => Reader.readFilmEvents(e, {filmId: 'film:1'}), () => Reader.readEventRefs(e, {id: 'x'})]) {
    assert.equal(await code(call()), 'event_authority_legacy', label + ': every D1 reader refuses');
  }
  assert.equal(count(file, 'event_record'), 0, label + ': nothing was written');
  // The legacy 0057 index writer is untouched by the marker: it keeps writing exactly as before.
  const row = await recordPublication(e, {id: 'legacy-1', type: 'watchlist', occurredAt: AT, payloadKey: 'events/pub/legacy-1.json'});
  assert.equal(row.id, 'legacy-1', label + ': the legacy publication path is unchanged');
  assert.equal(count(file, 'event_publication'), 1);
}
// No binding is not a database: the legacy `not_installed` state, as the other markers of this Worker treat it.
assert.equal((await Authority.readEventAuthority({})).proof, 'not_installed');
assert.equal(await code(Store.publishEvent({}, slot())), 'event_authority_legacy');

// A `sqlite_master` statement reads the whole catalog (about a thousand rows on D1), so one authority read asks it exactly once: the marker objects and the write-admission table together.
{
 const real=d1Standin(migrated()),asked=[];
 const authority=await Authority.readEventAuthority({DB:{prepare:text=>{asked.push(text);return real.prepare(text);},batch:list=>real.batch(list)}});
 assert.equal(authority.installed,true);
 assert.equal(asked.filter(text=>text.includes('sqlite_master')).length,1,'one catalog scan per authority read');
}

// ---- Invalid and unavailable fail closed: never the legacy route ----------------------------------------------------------------
{
  const unavailable = async (label, e) => {
    assert.equal(await code(Authority.readEventAuthority(e)), 'event_authority_unavailable', label + ': read');
    assert.equal(await code(Authority.guardLegacyEventWrite(e)), 'event_authority_unavailable', label + ': the legacy guard refuses (unavailable is not legacy)');
    assert.equal(await code(Authority.requireD1Route(e)), 'event_authority_unavailable', label + ': the D1 gate refuses');
    assert.equal(await code(Store.publishEvent(e, slot())), 'event_authority_unavailable', label + ': the publisher refuses');
    assert.equal(await code(Reader.readEventFeed(e)), 'event_authority_unavailable', label + ': the reader refuses');
  };
  const missingTable = migrated(); exec(missingTable, 'DROP TABLE event_authority_assert; DROP TABLE event_authority;');
  await unavailable('a missing marker at the current schema', env(missingTable));
  const partial = migrated(); exec(partial, 'DROP TABLE event_authority_assert;');
  await unavailable('a partial marker install (the fence sink dropped)', env(partial));
  // Every object of the integrity contract is required: a missing trigger still never authorizes a route.
  for (const trigger of ['event_authority_assert_insert', 'event_authority_one_way', 'event_authority_chain', 'event_authority_no_replace', 'event_authority_keep']) {
    const file = migrated(); exec(file, `DROP TRIGGER ${trigger};`);
    await unavailable('a missing trigger (' + trigger + ')', env(file));
  }
  // A trigger on the wrong table is not the guard, and a trigger stripped of its abort is not the fence or the one-way chain.
  const wrongTarget = migrated(); exec(wrongTarget, 'DROP TRIGGER event_authority_keep; CREATE TRIGGER event_authority_keep BEFORE DELETE ON film BEGIN SELECT 1; END;');
  await unavailable('a guard trigger on the wrong table', env(wrongTarget));
  const strippedFence = migrated(); exec(strippedFence, 'DROP TRIGGER event_authority_assert_insert; CREATE TRIGGER event_authority_assert_insert BEFORE INSERT ON event_authority_assert FOR EACH ROW BEGIN SELECT RAISE(IGNORE); END;');
  await unavailable('a malformed fence (it can no longer abort)', env(strippedFence));
  const strippedOneWay = migrated(); exec(strippedOneWay, 'DROP TRIGGER event_authority_one_way; CREATE TRIGGER event_authority_one_way BEFORE UPDATE ON event_authority FOR EACH ROW BEGIN SELECT 1; END;');
  await unavailable('a one-way guard stripped of its contract', env(strippedOneWay));
  const noReplace = migrated(); exec(noReplace, 'DROP TRIGGER event_authority_no_replace; CREATE TRIGGER event_authority_no_replace BEFORE INSERT ON event_authority FOR EACH ROW BEGIN SELECT 1; END;');
  await unavailable('a replacement guard stripped of its contract', env(noReplace));
  // The probe compares the whole stored definition with the migration's, not names or keywords: a same-named no-op delete guard, a fence whose abort is gone but whose predicate text remains,
  // and a sink without its CHECK are each refused.
  const noopKeep = migrated(); exec(noopKeep, 'DROP TRIGGER event_authority_keep; CREATE TRIGGER event_authority_keep BEFORE DELETE ON event_authority BEGIN SELECT 1; END;');
  await unavailable('a same-target no-op delete guard', env(noopKeep));
  const noAbort = migrated(); exec(noAbort, "DROP TRIGGER event_authority_assert_insert; CREATE TRIGGER event_authority_assert_insert BEFORE INSERT ON event_authority_assert FOR EACH ROW BEGIN SELECT 'event_authority_fence' WHERE NEW.ok IS NOT 1; SELECT RAISE(IGNORE); END;");
  await unavailable('a fence with its predicate text but without the abort', env(noAbort));
  const noAbortNoReplace = migrated(); exec(noAbortNoReplace, "DROP TRIGGER event_authority_no_replace; CREATE TRIGGER event_authority_no_replace BEFORE INSERT ON event_authority FOR EACH ROW WHEN EXISTS (SELECT 1 FROM event_authority) OR NEW.mode <> 'r2' BEGIN SELECT 1; END;");
  await unavailable('a replacement guard with its WHEN fragment but without the abort', env(noAbortNoReplace));
  const noCheckSink = migrated(); exec(noCheckSink, 'DROP TABLE event_authority_assert; CREATE TABLE event_authority_assert (ok INTEGER) STRICT; CREATE TRIGGER event_authority_assert_insert BEFORE INSERT ON event_authority_assert FOR EACH ROW BEGIN SELECT RAISE(ABORT, \'event_authority_fence\') WHERE NEW.ok IS NOT 1; SELECT RAISE(IGNORE); END;');
  await unavailable('a fence sink without its CHECK', env(noCheckSink));
  // Trigger-only (or index-only) residue below the version is a damaged install, never legitimate absence.
  const residue = migrated(61); exec(residue, 'CREATE TRIGGER event_authority_keep BEFORE DELETE ON film BEGIN SELECT 1; END;');
  await unavailable('trigger-only residue below the version', env(residue));
  const tableResidue = migrated(61); exec(tableResidue, 'CREATE TABLE event_authority_assert (ok INTEGER);');
  await unavailable('a fence table below the version', env(tableResidue));
  const versionMismatch = migrated(); exec(versionMismatch, 'DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=61;');
  await unavailable('the marker tables below their schema version', env(versionMismatch));
  const noRow = migrated(); exec(noRow, 'DROP TRIGGER event_authority_keep; DELETE FROM event_authority;');
  await unavailable('a missing marker row', env(noRow));
  const noContract = migrated(); exec(noContract, 'DELETE FROM schema_contract;');
  await unavailable('no contract row', env(noContract));
  await unavailable('a database that fails every call', {DB: {prepare() { throw new Error('boom'); }, batch: async () => { throw new Error('boom'); }}});
  // The row as the database answers it, forced past its CHECK constraints (a damaged or tampered database): every shape the contract does not name is refused.
  const forced = {
    'an unknown mode': {mode: 'closed', generation: 1, switched_at: null},
    'd1 at generation 0': {mode: 'd1', generation: 0, switched_at: '2026-12-05T20:00:00.000Z'},
    'r2 at generation 1': {mode: 'r2', generation: 1, switched_at: null},
    'r2 with a switch time': {mode: 'r2', generation: 0, switched_at: '2026-12-05T20:00:00.000Z'},
  };
  for (const [label, row] of Object.entries(forced)) {
    const real = d1Standin(migrated());
    const answer = {first: async () => row};
    const wrapped = {DB: {prepare: sqlText => /FROM event_authority a/.test(sqlText) ? {bind: () => answer, ...answer} : real.prepare(sqlText), batch: list => real.batch(list)}};
    await unavailable('an invalid marker row (' + label + ')', wrapped);
  }
}

// ---- The d1 route: the same gate for every path kind, no legacy write after the switch ---------------------------------------------
{
  const file = migratedD1(), e = env(file);
  const authority = await Authority.readEventAuthority(e);
  assert.deepEqual({mode: authority.mode, proof: authority.proof, generation: authority.generation}, {mode: 'd1', proof: 'd1', generation: 1});
  assert.equal(Authority.eventRoute(authority), 'd1');
  assert.equal((await Authority.requireD1Route(e)).generation, 1);
  assert.equal(await code(Authority.guardLegacyEventWrite(e)), 'event_authority_d1', 'a legacy write is refused after the switch');
  assert.throws(() => Authority.legacyBatchCondition(authority), error => error.code === 'event_authority_d1');
  assert.throws(() => Authority.d1BatchCondition({mode: 'r2', proof: 'explicit_r2', generation: 0}), error => error.code === 'event_authority_legacy');
  // Admission of every type, a replay, a lifecycle mutation and a direct publication all pass through the one gate.
  assert.equal((await Store.publishEvent(e, slot())).outcome, 'published', 'admission (watchlist)');
  assert.equal((await Store.publishEvent(e, slot())).outcome, 'replayed', 'replay');
  const filled = slot({refs: slot().refs.map(ref => ref.role === 'removed' ? {...ref, rating: 4.5, ratingObservedAt: '2026-12-05T12:00:00.000Z', explainedBy: ['watched']} : ref)});
  assert.equal((await Store.publishEvent(e, filled)).outcome, 'mutated', 'a lifecycle mutation (no new seq)');
  assert.equal((await Store.publishEvent(e, hour('provisional'))).outcome, 'published', 'admission (discovery)');
  assert.equal((await Store.publishEvent(e, hour('final'))).outcome, 'mutated', 'a Discovery phase mutation');
  assert.equal(count(file, 'event_record'), 2);
  const plan = await Store.planEventInsert(e, slot({id: 'planned-1'}));
  assert.equal(plan.statements.length > 1, true);
  assert.match(plan.statements[0].text, /^INSERT INTO event_authority_assert \(ok\) SELECT coalesce\(\(EXISTS \(SELECT 1 FROM event_authority WHERE id=1 AND mode='d1' AND generation=1\)( AND EXISTS \(SELECT 1 FROM event_write_admission WHERE id=1 AND closed=0\))?\),0\)/, 'the first statement of a caller batch is the d1 fence');
  assert.equal((await Reader.readEventFeed(e)).events.length, 2, 'the D1 reader serves at d1');
}

// ---- Archive hidden before the switch, served in the legacy shape after it --------------------------------------------------------
{
  const file = migrated(), e = env(file);
  const ARCHIVE = "INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count,source_count) SELECT 1,'legacy-event-1','watchlist','archive',0,'2026-12-01T10:00:00.000Z','2026-12-01T10:00:00.000Z',printf('%013d',9999999999999-(CAST(strftime('%s','2026-12-01T10:00:00') AS INTEGER)*1000+0))||'1'||'legacy-event-1','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',0,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','{}',0,0";
  exec(file, ARCHIVE);
  assert.equal(count(file, 'event_record', "origin='archive'"), 1);
  for (const call of [() => Reader.readEventFeed(e), () => Reader.readEventsAfter(e, {after: 0}), () => Reader.readFilmEvents(e, {filmId: 'film:1'}), () => Reader.readEventRefs(e, {id: 'legacy-event-1'})]) {
    assert.equal(await code(call()), 'event_authority_legacy', 'an imported archive row is invisible to every reader before the switch');
  }
  exec(file, SWITCH_SQL);
  const page = await Reader.readEventFeed(e);
  assert.deepEqual(page.events.map(event => event.id), ['legacy-event-1'], 'after the switch the archive row is served');
  assert.equal('seq' in page.events[0], false, 'in the legacy shape (no seq)');
}

// ---- No dual writes across the switch ------------------------------------------------------------------------------------------
{
  const file = migrated(), e = env(file);
  exec(file, 'CREATE TABLE legacy_witness (id TEXT PRIMARY KEY)');
  // A legacy writer reads its authority at the start of its request and carries the legacy condition on its own D1 batch.
  const start = await Authority.readEventAuthority(e);
  assert.equal(Authority.eventRoute(start), 'legacy');
  const legacyBatch = id => [Authority.fenceStatement(e, Authority.legacyBatchCondition(start)), e.DB.prepare('INSERT INTO legacy_witness (id) VALUES (?)').bind(id)];
  await e.DB.batch(legacyBatch('before-switch'));
  assert.equal(count(file, 'legacy_witness'), 1, 'a legacy batch commits while the marker is r2 at its generation');
  assert.equal(await code(Store.publishEvent(e, slot())), 'event_authority_legacy', 'the D1 publisher cannot write before the switch');
  exec(file, SWITCH_SQL);
  // The same legacy writer, still holding its r2 read, refuses at the commit of its D1 batch: the whole batch rolls back. (This is the same-D1 fence only: an R2 effect is outside it, and the
  // cross-store guarantee is the C2 quiescence and drain proof, not this module.)
  const stale = await code(e.DB.batch(legacyBatch('after-switch')));
  assert.match(String(stale), /event_authority_fence/, 'a stale r2 authority cannot commit a legacy batch');
  assert.equal(count(file, 'legacy_witness'), 1, 'nothing of the stale batch committed');
  assert.equal(await code(Authority.guardLegacyEventWrite(e)), 'event_authority_d1', 'a fresh legacy precheck refuses once the switch is visible');
  assert.equal((await Store.publishEvent(e, slot())).outcome, 'published', 'the D1 publisher writes after the switch');
  assert.equal(count(file, 'event_record'), 1);
  // A legacy batch read as "migration absent" is refused after the marker migration is applied too.
  const absent = migrated(61);
  const eAbsent = env(absent);
  const absentStart = await Authority.readEventAuthority(eAbsent);
  assert.equal(absentStart.proof, 'not_installed');
  const condition = Authority.legacyBatchCondition(absentStart);
  assert.match(condition.sql, /NOT EXISTS/);
  assert.equal(Number(sql(absent, `SELECT (${condition.sql}) AS ok`)[0].ok), 1, 'the absence condition holds while the migration is absent');
  exec(absent, '.read migrations/0062_event_authority.sql');
  assert.equal(Number(sql(absent, `SELECT (${condition.sql}) AS ok`)[0].ok), 0, 'and is false once the migration is applied: a batch prepared before it cannot commit after it');
}

// ---- The stale authority at the publisher's own commit ------------------------------------------------------------------------
{
  // The marker can only ever be d1 once switched; a restored or tampered database is the only way it can be anything else at commit. A scratch copy drops the triggers and turns the
  // marker back to r2 between the publisher's read and its batch: the commit-time fence refuses and nothing is written.
  const file = migratedD1();
  const real = d1Standin(file);
  let tampered = false;
  const spy = {DB: {prepare: text => real.prepare(text), batch: async list => {
    if (!tampered && list.some(item => /INSERT INTO event_record/.test(item.text))) {
      tampered = true;
      exec(file, "DROP TRIGGER event_authority_one_way; DROP TRIGGER event_authority_chain; UPDATE event_authority SET mode='r2', generation=0, switched_at=NULL WHERE id=1;");
    }
    return real.batch(list);
  }}};
  assert.equal(await code(Store.publishEvent(spy, slot())), 'event_authority_stale');
  assert.equal(count(file, 'event_record'), 0, 'the whole batch rolled back');
  assert.equal(count(file, 'event_ref'), 0);
  // Every batch kind is fenced: a replay and a mutation of an existing Event refuse too.
  const file2 = migratedD1();
  await Store.publishEvent(env(file2), slot());
  const real2 = d1Standin(file2);
  let tampered2 = false;
  const spy2 = {DB: {prepare: text => real2.prepare(text), batch: async list => {
    if (!tampered2 && list.some(item => /^INSERT INTO event_authority_assert/.test(item.text))) { tampered2 = true; exec(file2, "DROP TRIGGER event_authority_one_way; DROP TRIGGER event_authority_chain; UPDATE event_authority SET mode='r2', generation=0, switched_at=NULL WHERE id=1;"); }
    return real2.batch(list);
  }}};
  const filled = slot({refs: slot().refs.map(ref => ref.role === 'removed' ? {...ref, rating: 4.5, ratingObservedAt: '2026-12-05T12:00:00.000Z', explainedBy: ['watched']} : ref)});
  const before = sql(file2, 'SELECT rev, rev_digest FROM event_record');
  // The pre-batch read of the authority sees d1; the tamper happens inside the batch call, so the mutation batch is the one fenced.
  assert.equal(await code(Store.publishEvent(spy2, filled)), 'event_authority_stale', 'a lifecycle mutation is fenced');
  assert.deepEqual(sql(file2, 'SELECT rev, rev_digest FROM event_record'), before, 'the mutation did not commit');
}

// ---- The marker row disappears between planning and commit: the fence is an INSERT that always evaluates ---------------------------------
{
  const strip = file => exec(file, 'DROP TRIGGER event_authority_keep; DELETE FROM event_authority;');
  // The publisher (admission batch): the marker row is gone at commit, so the assertion is false and nothing commits.
  const file = migratedD1(), real = d1Standin(file);
  let hit = false;
  const spy = {DB: {prepare: text => real.prepare(text), batch: async list => { if (!hit && list.some(item => /INSERT INTO event_record/.test(item.text))) { hit = true; strip(file); } return real.batch(list); }}};
  assert.equal(await code(Store.publishEvent(spy, slot())), 'event_authority_stale', 'a missing marker row at commit is a false fence');
  assert.equal(count(file, 'event_record'), 0); assert.equal(count(file, 'event_ref'), 0);
  // planEventInsert with a carrier witness (the Letterboxd slot shape): the caller batch rolls back whole, the carrier row included.
  const f2 = migratedD1(), e2 = env(f2);
  exec(f2, "CREATE TABLE carrier (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO carrier VALUES ('c1','pending')");
  const plan = await Store.planEventInsert(e2, slot({id: 'planned-2'}));
  strip(f2);
  const batch = [...plan.statements, e2.DB.prepare("UPDATE carrier SET state='delivered' WHERE id='c1'")];
  assert.match(String(await code(e2.DB.batch(batch))), /event_authority_fence/, 'the planned batch aborts');
  assert.equal(count(f2, 'event_record'), 0); assert.deepEqual(sql(f2, 'SELECT state FROM carrier'), [{state: 'pending'}], 'no carrier write committed');
  // A stale legacy condition (read as r2) whose marker row is gone.
  const f3 = migrated(), e3 = env(f3);
  exec(f3, 'CREATE TABLE legacy_witness (id TEXT PRIMARY KEY)');
  const start = await Authority.readEventAuthority(e3);
  strip(f3);
  assert.match(String(await code(e3.DB.batch([Authority.fenceStatement(e3, Authority.legacyBatchCondition(start)), e3.DB.prepare("INSERT INTO legacy_witness VALUES ('x')")]))), /event_authority_fence/);
  assert.equal(count(f3, 'legacy_witness'), 0, 'the legacy D1 batch rolled back');
  // Only the sink's INSERT trigger is dropped between planning and commit: the sink's own CHECK still refuses a false assertion, the batch rolls back whole and the witness is not stored.
  const f5 = migratedD1(), e5 = env(f5);
  exec(f5, "CREATE TABLE carrier5 (id TEXT PRIMARY KEY, state TEXT NOT NULL); INSERT INTO carrier5 VALUES ('c','pending')");
  const plan5 = await Store.planEventInsert(e5, slot({id: 'planned-5'}));
  exec(f5, 'DROP TRIGGER event_authority_keep; DELETE FROM event_authority; DROP TRIGGER event_authority_assert_insert;');
  assert.match(String(await code(e5.DB.batch([...plan5.statements, e5.DB.prepare("UPDATE carrier5 SET state='delivered' WHERE id='c'")]))), /event_authority_assert_ok|CHECK constraint/, 'a false assertion is refused without its trigger');
  assert.equal(count(f5, 'event_record'), 0); assert.deepEqual(sql(f5, 'SELECT state FROM carrier5'), [{state: 'pending'}], 'the witness rolled back');
  assert.equal(count(f5, 'event_authority_assert'), 0, 'the sink stays empty');
  assert.ok(Authority.FENCE_VIOLATION.test('CHECK constraint failed: event_authority_assert_ok'), 'the stale-authority mapping covers the CHECK backstop');
  // The fence sink itself missing is a batch error, never a silent pass.
  const f4 = migratedD1(), e4 = env(f4);
  const plan4 = await Store.planEventInsert(e4, slot({id: 'planned-4'}));
  exec(f4, 'DROP TABLE event_authority_assert;');
  assert.notEqual(await code(e4.DB.batch(plan4.statements)), null, 'a missing sink aborts the batch');
  assert.equal(count(f4, 'event_record'), 0);
}

// ---- A read-only database: fail closed, nothing written --------------------------------------------------------------------------
{
  const file = migratedD1();
  const real = d1Standin(file);
  const readOnly = {DB: {prepare: text => real.prepare(text), batch: async () => { throw new Error('D1_ERROR: attempt to write a readonly database: SQLITE_READONLY'); }}};
  assert.equal((await Authority.requireD1Route(readOnly)).mode, 'd1', 'the marker read still works on a read-only database');
  assert.equal(await code(Store.publishEvent(readOnly, slot())), 'event_record_unavailable', 'a read-only database refuses the publication');
  assert.equal(count(file, 'event_record'), 0);
  assert.equal((await Reader.readEventFeed(env(file))).events.length, 0, 'reads still work');
}

// ---- The transition is one statement the database itself accepts once, and only in one direction -------------------------------------
{
  const file = migrated();
  switchEventsToD1(file);
  assert.throws(() => exec(file, "UPDATE event_authority SET mode='r2', generation=2, switched_at=NULL"), /event_authority_one_way|event_authority_chain/);
  assert.throws(() => exec(file, 'DELETE FROM event_authority'), /event_authority_keep/);
}

console.log('event authority ok');
