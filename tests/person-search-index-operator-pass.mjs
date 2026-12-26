// AIR-982, AIR-980: the owner-only Person search index operator, sections 13 to 20: hard pins and lost passes, read faults, cost, the schema pin, the self-running pass and concurrent writers.
// The first half is tests/person-search-index-operator.mjs. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {PERSON_SEARCH_BUILDER_VERSION} from '../src/domain/person-search-index.js';
import {bulkPersons, exec, rows, q} from './support/person-search-fixture.mjs';
import {planPersonSearchBackfillPage} from '../src/person-search-index-reconciler.js';
import {personSearchIndexOperator, advancePersonSearchAutorun, PERSON_SEARCH_AUTORUN, PERSON_SEARCH_PASS_PREFIX} from '../src/person-search-index-operator.js';
import {PERSON_SEARCH_MIGRATIONS, personSearchMigrationTargets, readPersonSearchMigrations} from '../src/person-search-migrations.js';
import {PERSON_SEARCH_PINNED_TABLES, PERSON_SEARCH_REQUIRED_INDEXES, personSearchSqlTargets, personSearchSqlTokens, personSearchTableKey, readPersonSearchSchemaPin} from '../src/person-search-schema-pin.js';
import {NAMES, bucket, envOf, run, count, MOVE_GENERATION, marker, units, addAlias, staged, copy, write, applyAll, fullPass, open, P6, H, base} from './support/person-search-operator-fixture.mjs';

// ---- 13. hard pins end a pass for good; too many moved ranges; concurrent calls of one pass; read faults ----
{
  const file = copy(base), env = envOf(file);
  await applyAll(env);
  for (const sql of [MOVE_GENERATION, 'UPDATE schema_contract SET version=version+1 WHERE id=1', "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1"]) {
    const own = copy(file), ownEnv = envOf(own, {}, env.BUCKET);
    const first = await run(ownEnv, {mode: 'parity', limit: 2});
    exec(own, sql);
    const second = await run(ownEnv, {mode: 'parity', passId: first.body.passId, limit: 2});
    assert.deepEqual([second.status, second.body.reason, second.body.complete, second.body.pages], [409, 'pins_moved', false, 0], sql);
    assert.equal((await run(ownEnv, {mode: 'parity', passId: first.body.passId})).body.reason, 'pins_moved');
  }
  const versioned = await fullPass(env);
  const key = PERSON_SEARCH_PASS_PREFIX + versioned.body.passId + '.json';
  const stored = env.BUCKET.objects.get(key);
  assert.equal(JSON.parse(stored.body).hard.builderVersion, PERSON_SEARCH_BUILDER_VERSION);
  stored.body = JSON.stringify({...JSON.parse(stored.body), hard: {...JSON.parse(stored.body).hard, builderVersion: 0}});
  assert.equal((await open(env, versioned.body.passId)).body.reason, 'pins_moved_since_pass', 'another builder contract cannot open');
  assert.equal((await run(env, {mode: 'parity', passId: versioned.body.passId})).body.reason, 'pins_moved');

  const many = copy(base), manyEnv = envOf(many);
  bulkPersons(many, Array.from({length: 45}, (_, n) => ['person:actor/bulk-' + String(n).padStart(2, '0'), 'Bulk Name ' + n]));
  assert.equal((await run(manyEnv, await write(manyEnv, {mode: 'apply', limit: 50, pages: 20}))).status, 200);
  const behind = await fullPass(manyEnv);
  assert.ok(behind.body.ranges > 20 && behind.body.gate.ok, JSON.stringify(behind.body));
  exec(many, "INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'x' FROM person WHERE true ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1");
  assert.deepEqual([(await open(manyEnv, behind.body.passId)).body.reason, marker(many)], ['pass_behind', 'closed']);
  let caught = await run(manyEnv, {mode: 'parity', passId: behind.body.passId, limit: 2, pages: 20});
  for (let n = 0; !caught.body.complete && n < 100; n++) caught = await run(manyEnv, {mode: 'parity', passId: behind.body.passId, limit: 2, pages: 20});
  assert.equal((await open(manyEnv, behind.body.passId)).body.marker, 'open');

  const start = await run(env, {mode: 'parity', limit: 2});
  const get = env.BUCKET.get;
  let waiting = [];
  env.BUCKET.get = async id => { const value = await get(id); await new Promise(resolve => { waiting.push(resolve); if (waiting.length === 2) waiting.forEach(done => done()); }); return value; };
  const both = await Promise.all([1, 2].map(() => run(env, {mode: 'parity', passId: start.body.passId, limit: 2})));
  assert.deepEqual(both.map(out => out.body.reason || 'ok').sort(), ['ok', 'pass_changed_concurrently']);
  env.BUCKET.get = get;

  const prepare = env.DB.prepare.bind(env.DB);
  let reads = 0;
  env.DB.prepare = sql => { if (sql.includes('AS redirected') && ++reads === 2) throw new Error('D1_ERROR: network connection lost SECRET'); return prepare(sql); };
  const faulted = await run(env, {mode: 'parity', limit: 2, pages: 20});
  assert.deepEqual([faulted.status, faulted.body.reason, faulted.body.failureClass, faulted.body.counts.examined], [503, 'read_failed', 'transport', 2]);
  assert.ok(!JSON.stringify(faulted.body).includes('SECRET'));
  env.DB.prepare = prepare;
  assert.equal((await run(env, {mode: 'parity', passId: faulted.body.passId, limit: 50, pages: 20})).body.complete, true);
  delete env.BUCKET;
  assert.equal((await run(env, {mode: 'parity'})).body.reason, 'storage_unavailable');
}

// ---- 14. the Film/Person hold, failure classes, read faults and the dry run's own answers ----
{
  const HOLD = "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1";
  const file = copy(base), env = envOf(file);
  let armed = true;
  const racing = envOf(file, {onBatch: statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(file, HOLD); } }});
  const out = await run(racing, await write(racing, {mode: 'apply'}));
  assert.deepEqual([out.body.reason, out.body.failureClass, out.body.batchIndex, units(file)], ['film_person_held', 'fence', 0, 0]);
  const held = await run(env, await write(env, {mode: 'apply'}));
  assert.deepEqual([held.body.reason, held.body.writes], ['film_person_held', 0]);

  for (const [message, failureClass] of [['D1_ERROR: network connection lost', 'transport'], ['UNIQUE constraint failed: x.y', 'constraint'], ['D1 DB is overloaded', 'overloaded'], ['CHECK constraint failed: ok >= 1', 'fence'], ['something SECRET', 'unknown']]) {
    const own = envOf(copy(base), {onBatch: statements => { if (!/^\s*SELECT/i.test(statements[0].text)) throw new Error(message); }});
    const failed = await run(own, await write(own, {mode: 'apply'}));
    assert.deepEqual([failed.body.reason, failed.body.failureClass, failed.body.batchIndex], ['batch_refused_or_unconfirmed', failureClass, 0], message);
    assert.ok(!JSON.stringify(failed.body).includes('SECRET'));
  }
  const fault = envOf(copy(base));
  let calls = 0;
  const planPage = (db, options) => { if (++calls === 3) throw new Error('D1_ERROR: network connection lost'); return planPersonSearchBackfillPage(db, options); };
  const read = await run(fault, await write(fault, {mode: 'apply', limit: 2, pages: 20}), {planPage});
  assert.deepEqual([read.body.reason, read.body.pages, read.body.failureClass], ['read_failed', 1, 'transport']);
  assert.ok(read.body.next, 'the last settled cursor is kept');

  const dry = envOf(copy(base));
  const coded = async (db, options) => { const result = await planPersonSearchBackfillPage(db, options); result.unavailableByCode = {'Yolkin Test!': 1}; return result; };
  const answer = await run(dry, {mode: 'dry_run', limit: 2, pages: 20}, {planPage: coded});
  assert.deepEqual(Object.keys(answer.body.unavailableByCode), ['person_search_unit_unbuildable']);
  // pinsStable is about the hard pins only: a data writer does not move it, a pin that moves during the call does
  for (const [change, stable] of [[`UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(H)}`, true], [MOVE_GENERATION, false], [HOLD, false]]) {
    const file = copy(base);
    let pages = 0;
    const moving = async (db, options) => { const result = await planPersonSearchBackfillPage(db, options); if (++pages === 2) exec(file, change); return result; };
    assert.equal((await run(envOf(file), {mode: 'dry_run', limit: 2, pages: 20}, {planPage: moving})).body.pinsStable, stable, change);
  }
}

// ---- 15. cost: a page reads rows in proportion to the page. No statement of dry_run, apply or a parity range walk scans a stored table (production holds 241 000 Persons) ----
{
  const file = copy(base);
  let seen = [];
  const env = envOf(file, {onQuery: text => { seen.push(text); }, onBatch: statements => { seen.push(...statements.map(item => item.text)); }});
  const scans = async (args, expected) => {
    seen = [];
    const out = await run(env, args);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const statements = [...seen];
    assert.ok(statements.length > 5, args.mode);
    const found = [];
    for (const text of statements) {
      for (const {detail} of (await env.DB.prepare('EXPLAIN QUERY PLAN ' + text).all()).results) {
        // json_each over a bound list and a VALUES list are not stored tables; sqlite_master is the schema catalog, read for the schema pin, whose size does not grow with the data
        if (/\bSCAN (?!(\d+ )?CONSTANT|\d+-ROW VALUES)/.test(detail) && !/VIRTUAL TABLE|sqlite_master/.test(detail)) found.push(detail.replace(/^\W+/, '').split(' ').slice(0, 2).join(' '));
      }
    }
    assert.deepEqual([...new Set(found)], expected, args.mode + ' scans');
    return out;
  };
  await scans({mode: 'dry_run', limit: 2}, []);
  await scans(await write(env, {mode: 'apply', limit: 2}), []);
  await scans(await write(env, {mode: 'apply', limit: 2}), []);
  // the one count of the Persons starts a pass; a continued pass reads it from its checkpoint
  const started = await scans({mode: 'parity', limit: 2}, ['SCAN person']);
  await scans({mode: 'parity', passId: started.body.passId, limit: 2}, []);
}

// ---- 16. under a writer that never stops, one parity call reads the whole catalog at most twice ----
{
  const file = copy(base);
  await applyAll(envOf(file));
  let settles = 0;
  // a settle binds several ranges, a range walk one
  const env = envOf(file, {onQuery: text => { if (text.includes('AS members') && text.includes('],[')) { settles += 1; exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(H)}`); } }});
  const out = await run(env, {mode: 'parity', limit: 2, pages: 20});
  assert.deepEqual([out.status, out.body.complete, settles], [200, false, 2], JSON.stringify(out.body));
}
// ---- 16. the schema pin: the real numbered migrations over the pass. An unrelated one keeps it, a change that can reach a verdict ends it ----
const LATEST = Math.max(...Object.keys(PERSON_SEARCH_MIGRATIONS).map(Number));
const numbered = version => fs.readFileSync('migrations/' + fs.readdirSync('migrations').find(name => name.startsWith(String(version).padStart(4, '0') + '_')), 'utf8');
const versionOf = file => Number(rows(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
// The index of the numbered 0092 is the staged file, already in the fixture: its version step alone, then every later file as it is, up to 0104.
const atHundredFour = async () => {
  const file = copy(base);
  await applyAll(envOf(file));
  exec(file, 'UPDATE schema_contract SET version=92 WHERE id=1');
  for (let version = 93; version <= 104; version++) exec(file, numbered(version));
  assert.equal(versionOf(file), 104);
  return file;
};
const v104 = await atHundredFour();
const startPass = async (file, store = bucket(), deps) => {
  const env = envOf(file, {}, store);
  const first = await run(env, {mode: 'parity', limit: 2}, deps);
  assert.deepEqual([first.status, first.body.complete], [200, false], JSON.stringify(first.body));
  return {env, passId: first.body.passId, key: PERSON_SEARCH_PASS_PREFIX + first.body.passId + '.json'};
};
const resume = (env, passId, deps) => run(env, {mode: 'parity', passId, limit: 2, pages: 20}, deps);
const checkpoint = (env, key) => JSON.parse(env.BUCKET.objects.get(key).body);
const rewrite = (env, key, change) => { const object = env.BUCKET.objects.get(key); const pass = JSON.parse(object.body); change(pass); object.body = JSON.stringify(pass); };

// The real 0105 lands in the middle of a pass: it goes on, completes and opens the marker.
{
  const file = copy(v104), {env, passId, key} = await startPass(file);
  const before = checkpoint(env, key);
  exec(file, numbered(105));
  assert.equal(versionOf(file), 105);
  const out = await resume(env, passId);
  assert.deepEqual([out.status, out.body.complete, out.body.pinsStable, out.body.gate?.ok], [200, true, true, true], JSON.stringify(out.body));
  assert.deepEqual([checkpoint(env, key).hard.schemaVersion, checkpoint(env, key).hard.schemaDigest], [105, before.hard.schemaDigest]);
  assert.equal((await open(env, passId)).body.marker, 'open');
  // the same between the pass and the opening
  const other = copy(v104), complete = envOf(other);
  const clean = await fullPass(complete);
  exec(other, numbered(105));
  assert.equal((await open(complete, clean.body.passId)).body.marker, 'open');
}

// Anything that can change a verdict ends the pass: a redefinition of a pinned table, a UNIQUE index on one, a trigger that writes one or aborts a write of one (with no version move), a migration
// that writes one. (A version this code does not know waits: section 17.)
{
  for (const sql of [
    'ALTER TABLE person_record_alias ADD COLUMN extra TEXT',
    'CREATE UNIQUE INDEX person_dimension_probe ON person_dimension (updated_at)',
    "CREATE TRIGGER probe_on_dimension BEFORE UPDATE ON person_dimension BEGIN SELECT RAISE(IGNORE); END",
    'CREATE TRIGGER probe_on_dimension AFTER UPDATE ON person_dimension BEGIN DELETE FROM person_search_term WHERE 0; END',
    'DROP TRIGGER person_record_immutable',
    'CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_writes AFTER INSERT ON probe BEGIN DELETE FROM person_localization_source WHERE person_id=new.id; END',
  ]) {
    const file = copy(v104), {env, passId} = await startPass(file);
    exec(file, sql);
    const out = await resume(env, passId);
    assert.deepEqual([out.status, out.body.reason, out.body.pages], [409, 'pins_moved', 0], sql);
  }
  for (const writes of ['UPDATE person_dimension SET value=value WHERE 0', 'DELETE FROM person_search_term WHERE 0', 'ALTER TABLE person ADD COLUMN x TEXT']) {
    const migrations = {...PERSON_SEARCH_MIGRATIONS, 105: personSearchMigrationTargets(writes)};
    const file = copy(v104), {env, passId} = await startPass(file);
    exec(file, 'UPDATE schema_contract SET version=105 WHERE id=1');
    assert.equal((await resume(env, passId, {migrations})).body.reason, 'pins_moved', writes);
  }
  // unrelated DDL with no version move changes nothing, nor does a trigger or a non-unique index on a pinned table that can change no row of one
  const file = copy(v104), {env, passId} = await startPass(file);
  exec(file, "CREATE TABLE probe (id TEXT, kind TEXT CHECK (kind='person')); CREATE INDEX probe_index ON probe (id); DROP INDEX person_record_by_person; CREATE INDEX person_dimension_probe ON person_dimension (updated_at);" +
    'CREATE TRIGGER probe_on_dimension AFTER UPDATE ON person_dimension BEGIN INSERT INTO probe (id) VALUES (new.person_id); END');
  assert.equal((await resume(env, passId)).body.complete, true);
}

// A checkpoint of the code before this pin (the global version, no digest), ended by nothing but 0105, resumes with what it had walked.
{
  const legacy = async (change = () => {}, sql = numbered(105), deps) => {
    const file = copy(v104), {env, passId, key} = await startPass(file);
    exec(file, sql);
    // what the old operator stored on its refusal
    rewrite(env, key, pass => { delete pass.hard.schemaDigest; delete pass.hard.schemaPinForm; pass.pinsStable = false; change(pass); });
    return {env, passId, key, walked: checkpoint(env, key).ranges.filter(range => range.p).length, out: await resume(env, passId, deps)};
  };
  const saved = await legacy();
  assert.deepEqual([saved.out.status, saved.out.body.complete, saved.out.body.gate?.ok], [200, true, true], JSON.stringify(saved.out.body));
  assert.ok(saved.walked > 0 && saved.out.body.counts.examined === 5 && saved.out.body.movedRanges === 0, JSON.stringify(saved.out.body));
  assert.equal(saved.out.body.pages, saved.out.body.ranges - saved.walked, 'the walked ranges are not walked again');
  assert.ok(checkpoint(saved.env, saved.key).hard.schemaDigest);
  const refused = async (label, ...args) => assert.equal((await legacy(...args)).out.body.reason, 'pins_moved', label);
  await refused('another marker', pass => { pass.hard.marker = 'open'; });
  await refused('another generation', pass => { pass.hard.authorityGeneration -= 2; });
  await refused('no version move explains the end', pass => { pass.hard.schemaVersion = 105; });
  for (const sql of ['DROP TRIGGER film_person_authority_no_delete', 'DROP INDEX unrelated_index', 'UPDATE person_record SET person_id=person_id WHERE 0']) {
    await refused(sql, undefined, numbered(105), {migrations: {...PERSON_SEARCH_MIGRATIONS, 105: personSearchMigrationTargets(sql)}});
  }
  // a pass that stored why it ended stays ended
  const file = copy(v104), {env, passId, key} = await startPass(file);
  exec(file, numbered(105));
  rewrite(env, key, pass => { pass.pinsStable = false; pass.endReason = {moved: ['authorityGeneration']}; });
  assert.equal((await resume(env, passId)).body.reason, 'pins_moved');
}

// The real 0112 (AIR-1184): AFTER triggers ON pinned tables that write only the footer tables.
const v111 = copy(v104);
for (let version = 105; version <= 111; version++) exec(v111, numbered(version));
const FOOTER_TABLES = ['person_footer_flags', 'person_footer_totals'];
{
  for (const [, body] of numbered(112).matchAll(/(CREATE TRIGGER[\s\S]*?\nEND;)/g)) {
    const {writes} = personSearchSqlTargets(body);
    assert.ok(writes.length && writes.every(table => FOOTER_TABLES.includes(table)), body.slice(0, 80) + ' ' + writes);
    assert.ok(!/\braise\b/i.test(body));
  }
  const file = copy(v111), {env, passId, key} = await startPass(file);
  const before = checkpoint(env, key);
  exec(file, numbered(112));
  assert.equal(versionOf(file), 112);
  const out = await resume(env, passId);
  assert.deepEqual([out.status, out.body.complete, out.body.gate?.ok], [200, true, true], JSON.stringify(out.body));
  assert.deepEqual([checkpoint(env, key).hard.schemaVersion, checkpoint(env, key).hard.schemaDigest, checkpoint(env, key).hard.schemaPinForm], [112, before.hard.schemaDigest, 2]);
  assert.equal((await open(env, passId)).body.marker, 'open');
}

// A pass of the earlier digest form (every object on a pinned table and every writing trigger), ended by 0112, is taken up again: by parity and by the self-running pass.
{
  const formerDigest = async file => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify((await readPersonSearchSchemaPin(d1Standin(file))).former.map(item => item.row)))))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  // what the operator of the earlier form had stored when 0112 ended its pass
  const ended = async ({sql = '', change = () => {}, keep} = {}) => {
    const file = copy(v111), {env, passId, key} = await startPass(file);
    const schemaDigest = await formerDigest(file);
    rewrite(env, key, pass => { pass.hard.schemaDigest = schemaDigest; delete pass.hard.schemaPinForm; if (!keep) pass.pinsStable = false; });
    exec(file, numbered(112));
    if (sql) exec(file, sql);
    rewrite(env, key, change);
    return {file, env, passId, key, walked: checkpoint(env, key).ranges.filter(range => range.p).length};
  };
  const saved = await ended();
  assert.notEqual(await formerDigest(saved.file), checkpoint(saved.env, saved.key).hard.schemaDigest, 'the earlier form does see 0112');
  const out = await resume(saved.env, saved.passId);
  assert.deepEqual([out.status, out.body.complete, out.body.gate?.ok, out.body.movedRanges], [200, true, true, 0], JSON.stringify(out.body));
  assert.ok(saved.walked > 0);
  assert.equal(out.body.pages, out.body.ranges - saved.walked, 'the walked ranges are not walked again');
  assert.equal(checkpoint(saved.env, saved.key).hard.schemaPinForm, 2);
  // one still running under the earlier form goes on, with or without a migration in between
  const running = await ended({keep: true});
  assert.equal((await resume(running.env, running.passId)).body.gate?.ok, true);

  const auto = await ended();
  const started = await run(auto.env, await write(auto.env, {mode: 'start', passId: auto.passId}));
  assert.equal(started.body.ok, true, JSON.stringify(started.body));
  await advancePersonSearchAutorun(auto.env, {now: () => Date.parse('2026-12-26T13:00:00Z')});
  const state = JSON.parse(auto.env.BUCKET.objects.get(PERSON_SEARCH_PASS_PREFIX + 'autorun.json').body);
  assert.deepEqual([state.stopped, state.passId, state.progress.gate.ok], ['complete', auto.passId, true], JSON.stringify(state));

  const refused = async (label, options, deps) => {
    const pass = await ended(options);
    assert.equal((await run(pass.env, await write(pass.env, {mode: 'start', passId: pass.passId}), deps)).body.reason, 'pass_pins_moved', label);
    const answer = await resume(pass.env, pass.passId, deps);
    assert.deepEqual([answer.body.reason, answer.body.pages], ['pins_moved', 0], label);
  };
  for (const sql of [
    'ALTER TABLE person_record_alias ADD COLUMN extra TEXT',
    'DROP TRIGGER person_record_immutable',
    // gone, harmless or not: the earlier form read it, so what else changed with it cannot be told
    'DROP INDEX person_record_by_person',
    // harmless, but no migration created it
    'CREATE INDEX by_hand ON person_dimension (updated_at)',
    'CREATE TRIGGER by_hand AFTER UPDATE ON person_dimension BEGIN SELECT 1; END',
    'CREATE TRIGGER by_hand AFTER UPDATE ON person_footer_totals BEGIN DELETE FROM person_search_term WHERE 0; END',
    // a trigger of 0112 redefined to write a pinned table
    'DROP TRIGGER person_footer_sort_insert; CREATE TRIGGER person_footer_sort_insert AFTER INSERT ON person_search_sort BEGIN DELETE FROM person_search_term WHERE 0; END',
    // a pinned table now writes through a footer table: its chain reaches back
    'CREATE TRIGGER by_hand AFTER INSERT ON person_footer_flags BEGIN UPDATE person SET id=id WHERE 0; END',
  ]) await refused(sql, {sql});
  await refused('another generation', {change: pass => { pass.hard.authorityGeneration -= 2; }});
  await refused('another marker', {change: pass => { pass.hard.marker = 'open'; }});
  await refused('another builder', {change: pass => { pass.hard.builderVersion = 0; }});
  const current = copy(v111), stays = await startPass(current);
  exec(current, numbered(112));
  rewrite(stays.env, stays.key, pass => { pass.pinsStable = false; pass.endReason = {moved: ['schemaDigest']}; });
  assert.equal((await resume(stays.env, stays.passId)).body.reason, 'pins_moved', 'ended with a stored reason');
  assert.equal((await run(stays.env, await write(stays.env, {mode: 'start', passId: stays.passId}))).body.reason, 'pass_pins_moved');
  await refused('no version move explains the end', {change: pass => { pass.hard.schemaVersion = 112; }});
  await refused('a later migration writes a pinned table', {sql: 'UPDATE schema_contract SET version=113 WHERE id=1'}, {migrations: {...PERSON_SEARCH_MIGRATIONS, 113: personSearchMigrationTargets('UPDATE person_search_sort SET sort_key=sort_key WHERE 0')}});
  // nothing to leave out: no object of the migrations in between explains why it ended
  const after = copy(v111);
  exec(after, numbered(112));
  const unexplained = await startPass(after);
  const schemaDigest = await formerDigest(after);
  rewrite(unexplained.env, unexplained.key, pass => { pass.hard.schemaDigest = schemaDigest; delete pass.hard.schemaPinForm; pass.pinsStable = false; });
  exec(after, 'UPDATE schema_contract SET version=113 WHERE id=1');
  assert.equal((await resume(unexplained.env, unexplained.passId, {migrations: {...PERSON_SEARCH_MIGRATIONS, 113: personSearchMigrationTargets('SELECT 1')}})).body.reason, 'pins_moved');
  const defective = await ended({change: pass => { pass.ranges.find(range => range.c).c[3] = 1; }});
  assert.equal((await run(defective.env, await write(defective.env, {mode: 'start', passId: defective.passId}))).body.reason, 'pass_has_defects');
}

// ---- 17. a migration applied before its Worker is deployed (the real 0113 and 0114): the pass waits; the one such a Worker ended is taken up again ----
{
  const KEY = PERSON_SEARCH_PASS_PREFIX + 'autorun.json';
  const until = last => Object.fromEntries(Object.entries(PERSON_SEARCH_MIGRATIONS).filter(([version]) => Number(version) <= last));
  const old = {migrations: until(113)};
  const v113 = copy(v111);
  exec(v113, numbered(112));
  exec(v113, numbered(113));
  const stored = (env, key) => env.BUCKET.objects.get(key).body;

  const file = copy(v113), {env, passId, key} = await startPass(file);
  const complete = copy(v113), done = await startPass(complete);
  assert.equal((await resume(done.env, done.passId, old)).body.complete, true);
  const before = stored(env, key);
  exec(file, numbered(114));
  exec(complete, numbered(114));
  const waits = await resume(env, passId, old);
  assert.deepEqual([waits.status, waits.body.reason, waits.body.writes, stored(env, key)], [409, 'schema_ahead_of_worker', 0, before]);
  const objects = env.BUCKET.objects.size;
  assert.equal((await run(env, {mode: 'parity'}, old)).body.reason, 'schema_ahead_of_worker');
  assert.equal(env.BUCKET.objects.size, objects, 'no new pass is created');
  assert.equal((await run(done.env, await write(done.env, {mode: 'open_marker', passId: done.passId}), old)).body.reason, 'schema_ahead_of_worker');
  assert.equal(marker(complete), 'closed');
  assert.equal((await run(done.env, await write(done.env, {mode: 'open_marker', passId: done.passId}))).body.marker, 'open', 'the deployed Worker opens with the same pass');

  // anything else that moved still ends it, and the reason is stored
  const moved = copy(v113), other = await startPass(moved);
  exec(moved, numbered(114));
  exec(moved, MOVE_GENERATION);
  assert.equal((await resume(other.env, other.passId, old)).body.reason, 'pins_moved');
  const reason = checkpoint(other.env, other.key).endReason;
  assert.ok(reason.moved.includes('authorityGeneration') && reason.from === 113 && reason.to === 114 && reason.at, JSON.stringify(reason));
  assert.equal((await run(other.env, await write(other.env, {mode: 'start', passId: other.passId}))).body.reason, 'pass_pins_moved');

  const redefined = copy(v113), changed = await startPass(redefined);
  exec(redefined, numbered(114));
  exec(redefined, 'ALTER TABLE person_record_alias ADD COLUMN extra TEXT');
  assert.equal((await resume(changed.env, changed.passId, old)).body.reason, 'pins_moved', 'a changed definition is not waited for');

  // the self-running pass waits, stops resumably after the bound, and `start` adopts it
  let at = Date.parse('2026-12-27T01:00:00Z');
  const state = () => JSON.parse(env.BUCKET.objects.get(KEY).body);
  const tick = deps => advancePersonSearchAutorun(env, {now: () => at, operator: personSearchIndexOperator({now: () => at, ...deps})});
  const start = async deps => run(env, await write(env, {mode: 'start', passId}), {now: () => at, ...deps});
  assert.equal((await start(old)).body.ok, true);
  for (let i = 1; i < PERSON_SEARCH_AUTORUN.schemaWaitsMax; i += 1) { await tick(old); at += PERSON_SEARCH_AUTORUN.backoffMs; }
  assert.deepEqual([state().running, state().schemaWaits, stored(env, key)], [true, PERSON_SEARCH_AUTORUN.schemaWaitsMax - 1, before]);
  await tick(old);
  assert.deepEqual([state().running, state().stopped], [false, 'schema_ahead_of_worker']);
  assert.equal((await start(old)).body.ok, true);
  await tick(old);
  assert.deepEqual([state().running, state().schemaWaits], [true, 1]);
  at += PERSON_SEARCH_AUTORUN.backoffMs;
  await tick();
  assert.deepEqual([state().stopped, state().progress.gate.ok], ['complete', true], JSON.stringify(state()));

  // the migration lands during a portion: the portion is dropped whole
  const mid = copy(v113);
  let armed = false;
  const midEnv = envOf(mid, {onQuery: async text => { if (armed && text.startsWith('WITH r AS')) { armed = false; exec(mid, numbered(114)); } }});
  const first = await run(midEnv, {mode: 'parity', limit: 2}, old), midKey = PERSON_SEARCH_PASS_PREFIX + first.body.passId + '.json', saved = stored(midEnv, midKey);
  armed = true;
  assert.equal((await run(midEnv, {mode: 'parity', passId: first.body.passId, limit: 2}, old)).body.reason, 'schema_ahead_of_worker');
  assert.equal(stored(midEnv, midKey), saved);

  // what the Worker without 0114 stored before this change: ended, no reason
  const ended = async (change = () => {}, sql = '') => {
    const database = copy(v113), pass = await startPass(database);
    exec(database, numbered(114));
    if (sql) exec(database, sql);
    rewrite(pass.env, pass.key, checkpoint => { checkpoint.pinsStable = false; change(checkpoint); });
    return pass;
  };
  const revived = await ended();
  assert.equal((await run(revived.env, await write(revived.env, {mode: 'start', passId: revived.passId}))).body.ok, true);
  await advancePersonSearchAutorun(revived.env, {now: () => Date.parse('2026-12-27T01:00:00Z')});
  assert.deepEqual([JSON.parse(revived.env.BUCKET.objects.get(KEY).body).stopped, checkpoint(revived.env, revived.key).pinsStable], ['complete', true]);
  // an old Worker behind again does not spoil it
  const behind = await ended(), kept = stored(behind.env, behind.key);
  assert.equal((await resume(behind.env, behind.passId, old)).body.reason, 'schema_ahead_of_worker');
  assert.equal(stored(behind.env, behind.key), kept);
  for (const [label, change, sql] of [
    ['a stored reason', checkpoint => { checkpoint.endReason = {moved: ['marker']}; }],
    ['another generation', checkpoint => { checkpoint.hard.authorityGeneration -= 2; }],
    ['another digest', checkpoint => { checkpoint.hard.schemaDigest = '0'.repeat(64); }],
    ['no version move', checkpoint => { checkpoint.hard.schemaVersion = 114; }],
    ['a defect', checkpoint => { checkpoint.ranges.find(range => range.c).c[3] = 1; }],
    ['strays', checkpoint => { checkpoint.strays = 1; }],
    ['a changed pinned table', undefined, 'ALTER TABLE person_record_alias ADD COLUMN extra TEXT'],
  ]) {
    const pass = await ended(change, sql);
    assert.equal((await resume(pass.env, pass.passId)).body.reason, 'pins_moved', label);
  }
}

// Every table the operator and the planner read is pinned.
{
  const file = copy(base), seen = [];
  const env = envOf(file, {onQuery: text => { seen.push(text); }, onBatch: statements => { seen.push(...statements.map(item => item.text)); }});
  await applyAll(env);
  const clean = await fullPass(env);
  assert.equal((await open(env, clean.body.passId)).body.marker, 'open');
  // Any identifier that names a stored table or view counts, however it is joined or quoted.
  const tables = new Set(rows(file, "SELECT name FROM sqlite_master WHERE type IN ('table','view')").map(item => item.name.toLowerCase()));
  const named = text => personSearchSqlTokens(text).map(token => token.word ?? token.name).filter(name => tables.has(name));
  assert.deepEqual(named('SELECT 1 FROM person p, "film_person_credit" c, main . [person_alias] a'), ['person', 'film_person_credit', 'person_alias']);
  const read = new Set(seen.flatMap(named));
  // film_person_cas is the write-only table of the batch assertions; schema_contract is the version this pin replaces.
  for (const other of ['schema_contract', 'film_person_cas']) read.delete(other);
  assert.deepEqual([...read].filter(table => !PERSON_SEARCH_PINNED_TABLES.includes(table)), []);
}

// every index of the search index named with INDEXED BY is a required one
{
  const source = ['src/person-search-index-operator.js', 'src/person-search-index-reconciler.js', 'src/person-search-index-access.js'].map(name => fs.readFileSync(name, 'utf8')).join();
  const named = [...source.matchAll(/INDEXED BY (person_search_\w+)|(?:byPerson|sortOrder): '(\w+)'/g)].map(match => match[1] ?? match[2]);
  assert.deepEqual([...new Set(named)].sort(), [...PERSON_SEARCH_REQUIRED_INDEXES].sort());
}

// ---- 17. reading SQL: every spelling of a written table; what cannot be read ends a pass; cascades; duplicate numbers ----
{
  for (const [sql, table] of [
    ['DELETE FROM"person";', 'person'], ['INSERT INTO[person_record] (record_id) VALUES (1)', 'person_record'], ['UPDATE`person` SET id=id', 'person'], ['UPDATE OR IGNORE"person" SET id=id', 'person'],
    ['UPDATE main . person SET id=id', 'person'], ['UPDATE "main"."person" SET id=id', 'person'], ['ALTER TABLE"person" ADD COLUMN x', 'person'], ['DELETE/* c */FROM/**/person', 'person'],
    ['DELETE -- c\n FROM\n-- d\nperson', 'person'], ['INSERT OR REPLACE INTO person VALUES (1)', 'person'], ["DELETE FROM 'Person'", 'person'], ['REPLACE INTO"person_dimension" VALUES (1)', 'person_dimension'],
    ['CREATE TABLE IF NOT EXISTS[person] (id)', 'person'], ['ALTER TABLE x RENAME TO"person"', 'person'], ['CREATE UNIQUE INDEX i ON"person"(id)', 'person'],
    ['CREATE TRIGGER t AFTER INSERT ON x BEGIN DELETE FROM"person"; END', 'person'],
  ]) {
    assert.ok(personSearchSqlTargets(sql).targets.includes(table), sql);
    assert.ok(personSearchMigrationTargets(sql).targets.includes(personSearchTableKey(table)), sql);
  }
  for (const [sql, attached, created] of [['CREATE TEMP TRIGGER IF NOT EXISTS"t" AFTER UPDATE OF a ON main.person BEGIN SELECT 1; END', ['person'], ['t']], ['CREATE INDEX IF NOT EXISTS i ON person(a)', ['person'], ['i']], ['CREATE UNIQUE INDEX i ON person(a)', [], []], ['CREATE INDEX i ON person_search_sort(a)', [], ['i']]]) {
    const read = personSearchSqlTargets(sql);
    assert.deepEqual([read.attached, read.creates, read.targets.some(name => name.startsWith('person'))], [attached, created, !attached.length], sql);
  }
  assert.deepEqual(personSearchSqlTargets("SELECT 'DELETE FROM person', replace(a,'x','y') -- UPDATE person\n/* DELETE FROM person */").writes, []);
  assert.deepEqual(personSearchSqlTargets('CREATE TRIGGER t BEFORE UPDATE OF id ON x BEGIN INSERT INTO y VALUES (1) ON CONFLICT(a) DO UPDATE SET a=1; END').writes, ['y']);
  for (const sql of ["DELETE FROM 'person", 'UPDATE /* open', 'DELETE FROM (person)', 'INSERT INTO ;']) assert.deepEqual(personSearchMigrationTargets(sql), {targets: null, attached: [], creates: [], drops: true}, sql);
  assert.deepEqual(Object.entries(PERSON_SEARCH_MIGRATIONS).filter(([, item]) => !item.targets), [], 'every numbered migration is read');

  const directory = fs.mkdtempSync((process.env.TMPDIR || '/tmp') + '/person-search-migrations-');
  const write2 = (name, sql) => fs.writeFileSync(directory + '/' + name, sql);
  write2('0001_a.sql', 'DELETE FROM person'); write2('0001_b.sql', 'DROP INDEX i; DELETE FROM other'); write2('0002_a.sql', "DELETE FROM 'x"); write2('0002_b.sql', 'SELECT 1');
  const merged = readPersonSearchMigrations(new URL('file://' + directory + '/'));
  assert.deepEqual([merged[1].targets, merged[1].drops, merged[2].targets], [['person', 'other', 'i'].map(personSearchTableKey).sort(), true, null]);
  fs.rmSync(directory, {recursive: true, force: true});

  const namesOf = async sql => { const file = copy(v104); exec(file, sql); return (await readPersonSearchSchemaPin(d1Standin(file))).names; };
  const chain = await namesOf('CREATE TABLE grand (id TEXT PRIMARY KEY); CREATE TABLE parent (id TEXT PRIMARY KEY, g TEXT REFERENCES grand(id) ON UPDATE NO ACTION ON DELETE CASCADE);' +
    'CREATE TABLE late (id TEXT PRIMARY KEY); CREATE TABLE plain (id TEXT PRIMARY KEY);' +
    'ALTER TABLE person_dimension ADD COLUMN p TEXT REFERENCES parent(id) ON DELETE SET NULL; ALTER TABLE person_record_alias ADD COLUMN l TEXT REFERENCES"late"(id) MATCH FULL ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;' +
    'ALTER TABLE person_record ADD COLUMN n TEXT REFERENCES plain(id) ON DELETE NO ACTION');
  assert.deepEqual(['grand', 'parent', 'late', 'plain'].map(name => chain.has(name)), [true, true, true, false]);
  // tbl_name keeps the spelling of its statement
  const cased = copy(v104), pinOf = async () => (await readPersonSearchSchemaPin(d1Standin(cased))).digest;
  const before = await pinOf();
  exec(cased, 'CREATE UNIQUE INDEX cased_probe ON PERSON_DIMENSION (updated_at)');
  assert.notEqual(await pinOf(), before);
  assert.ok((await namesOf('CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_writes AFTER INSERT ON PROBE BEGIN DELETE FROM"Person_Dimension" WHERE 0; END')).has('probe'));
}

// ---- 18. a definition that changes between the pins of open_marker and its batch rolls the batch back ----
for (const [sql, refused] of [['CREATE TRIGGER probe_late AFTER UPDATE ON person_dimension BEGIN SELECT 1; END', false], ['DROP INDEX person_record_by_person', false],
  ['CREATE TRIGGER probe_late AFTER UPDATE ON person_dimension BEGIN DELETE FROM person_localization_source; END', true], ['CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_late AFTER INSERT ON probe BEGIN DELETE FROM person_localization_source; END', true]]) {
  const file = copy(v104);
  let armed = false;
  const env = envOf(file, {onBatch: statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(file, sql); } }});
  const clean = await fullPass(env);
  const args = await write(env, {mode: 'open_marker', passId: clean.body.passId});
  armed = true;
  const out = await run(env, args);
  // what can change no row only moves the fenced definitions: the next attempt opens
  assert.deepEqual(refused ? [out.body.reason, marker(file)] : [out.body.marker, marker(file)], refused ? ['pins_moved_since_pass', 'closed'] : ['open', 'open'], sql);
}

// ---- 18b. the indexes named by INDEXED BY: dropping either ends a pass, refuses an opening and is seen in a migration ----
for (const index of PERSON_SEARCH_REQUIRED_INDEXES) {
  const drop = 'DROP INDEX ' + index;
  const file = copy(v104), {env, passId} = await startPass(file);
  exec(file, drop);
  assert.equal((await resume(env, passId)).body.reason, 'pins_moved', drop);
  // between the pins of open_marker and its batch
  const late = copy(v104);
  let armed = false;
  const lateEnv = envOf(late, {onBatch: statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(late, drop); } }});
  const clean = await fullPass(lateEnv);
  const args = await write(lateEnv, {mode: 'open_marker', passId: clean.body.passId});
  armed = true;
  assert.deepEqual([(await run(lateEnv, args)).body.reason, marker(late)], ['pins_moved_since_pass', 'closed'], drop);
  // a migration that drops it, even one that creates it again, and one that creates an index of the search index
  for (const sql of [drop, 'DROP INDEX IF EXISTS main."' + index + '"; CREATE INDEX ' + index + ' ON person_search_term (person_id)', 'CREATE INDEX probe_index ON person_search_sort (sort_key)']) {
    const other = copy(v104), pass = await startPass(other);
    exec(other, 'UPDATE schema_contract SET version=105 WHERE id=1');
    assert.equal((await resume(pass.env, pass.passId, {migrations: {...PERSON_SEARCH_MIGRATIONS, 105: personSearchMigrationTargets(sql)}})).body.reason, 'pins_moved', sql);
  }
}
// an index that was already missing when the pass started: the opening batch refuses
{
  const file = copy(v104);
  exec(file, 'DROP INDEX person_search_sort_order');
  const env = envOf(file), clean = await fullPass(env);
  const out = await open(env, clean.body.passId);
  assert.deepEqual([out.body.reason, out.body.broken, marker(file)], ['index_structure_broken', ['required_index_missing'], 'closed'], JSON.stringify(out.body));
}

// ---- 19. the self-running parity pass (AIR-980) ----
{
  const KEY = PERSON_SEARCH_PASS_PREFIX + 'autorun.json';
  const file = await staged(); let queries = 0;
  const env = envOf(file, {onQuery: () => { queries += 1; }, onBatch: () => { queries += 1; }});
  await applyAll(env);
  const NOON = Date.parse('2026-12-26T12:00:00Z');
  let at = NOON;
  const tick = deps => advancePersonSearchAutorun(env, {now: () => at, ...deps});
  const state = () => JSON.parse(env.BUCKET.objects.get(KEY).body);
  const start = async extra => run(env, await write(env, {mode: 'start', ...extra}), {now: () => at});
  const answer = body => ({operator: async () => ({status: body.ok ? 200 : 409, body})});

  // idle: no run, no D1 query, no object
  queries = 0;
  assert.equal(await tick(), null);
  assert.deepEqual([queries, env.BUCKET.objects.has(KEY)], [0, false]);
  assert.equal((await run(env, {})).body.autorun, undefined);
  assert.equal((await run(env, {mode: 'start'})).body.reason, 'confirm_required');
  assert.equal((await start({expectedSchemaVersion: 1})).body.reason, 'schema_version_moved');
  assert.equal((await start({passId: '00000000-0000-0000-0000-000000000000'})).body.reason, 'pass_unknown');

  // adopts a pass in progress and finishes it, writing nothing to the index
  const manual = await run(env, {mode: 'parity', limit: 2});
  assert.equal(manual.body.complete, false);
  const before = units(file);
  assert.equal((await start({passId: manual.body.passId})).body.autorun.running, true);
  assert.equal((await start({})).body.reason, 'autorun_running');
  queries = 0;
  await tick();
  assert.deepEqual([state().running, state().stopped, state().passId, state().progress.gate.ok], [false, 'complete', manual.body.passId, true], JSON.stringify(state()));
  assert.deepEqual([units(file), marker(file)], [before, 'closed']);
  const shown = (await run(env, {})).body.autorun;
  assert.equal(shown.progress.examined, 5);
  assert.doesNotMatch(JSON.stringify(shown), NAMES);
  queries = 0;
  assert.equal(await tick(), null);
  assert.equal(queries, 0);

  // lease, EPG window, stop during a portion
  await start({});
  let release, entered = 0;
  const slow = {operator: () => { entered += 1; return new Promise(resolve => { release = resolve; }); }};
  const first = tick(slow);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal(await tick(slow), null, 'leased');
  assert.equal(entered, 1);
  assert.equal((await run(env, {mode: 'stop'})).body.autorun.stopped, 'owner');
  release({body: {ok: true, complete: false}});
  await first;
  assert.deepEqual([state().running, state().stopped], [false, 'owner'], 'the stop stands');
  assert.equal((await run(env, {mode: 'stop'})).body.already, true);
  at += PERSON_SEARCH_AUTORUN.leaseMs;
  await start({});
  for (const time of ['15:30', '16:00', '17:29']) { at = Date.parse('2026-12-26T' + time + ':00Z'); assert.equal(await tick(slow), null, time); }
  assert.equal(entered, 1);

  // overload backs off 5 minutes and stops after six in a row; a success resets the count
  at = NOON + 86400000;
  const overloaded = answer({ok: false, reason: 'read_failed', failureClass: 'overloaded'});
  await tick(overloaded);
  assert.equal(state().notBefore, at + 5 * 60 * 1000);
  at += 5 * 60 * 1000 - 1;
  assert.equal(await tick(overloaded), null, 'backing off');
  at += PERSON_SEARCH_AUTORUN.backoffMs; await tick(answer({ok: true, complete: false}));
  assert.equal(state().overloads, 0);
  for (let i = 0; i < 5; i += 1) { at += PERSON_SEARCH_AUTORUN.backoffMs; await tick(overloaded); }
  assert.deepEqual([state().running, state().overloads], [true, 5]);
  at += PERSON_SEARCH_AUTORUN.backoffMs; await tick(overloaded);
  assert.deepEqual([state().stopped, state().overloads], ['overloaded', 6]);

  // a run stored under the former 30 minute back-off and 3 portion threshold waits 5 minutes and goes on
  at = NOON + 86400000;
  await start({});
  env.BUCKET.objects.get(KEY).body = JSON.stringify({...state(), overloads: 2, updatedAt: new Date(at).toISOString(), notBefore: at + 30 * 60 * 1000});
  at += 5 * 60 * 1000 - 1;
  assert.equal(await tick(overloaded), null, 'clamped wait not over');
  at += 1;
  await tick(overloaded);
  assert.deepEqual([state().running, state().overloads, state().notBefore], [true, 3, at + 5 * 60 * 1000]);
  await run(env, {mode: 'stop'});

  // every other stop is final at once
  const counts = {examined: 1, missing: 0, stale: 0, extra: 0, unavailable: 0, retiredWithoutRedirect: 0, strays: 0};
  for (const [deps, reason] of [
    [answer({ok: true, complete: false, counts: {...counts, stale: 1}}), 'defects'],
    [answer({ok: false, reason: 'pins_moved'}), 'pins_moved'],
    [answer({ok: false, reason: 'read_failed', failureClass: 'unknown'}), 'unknown_error'],
    [{operator: async () => { throw new Error('boom'); }}, 'unknown_error'],
    [answer({ok: false, reason: 'index_schema_absent'}), 'index_schema_absent'],
  ]) {
    at = NOON + 2 * 86400000;
    assert.equal((await start({})).body.ok, true);
    await tick(deps);
    assert.deepEqual([state().running, state().stopped], [false, reason]);
    assert.equal(await tick(slow), null);
  }
  // portions cut off by the platform, and a settle that never converges
  await start({});
  env.BUCKET.objects.get(KEY).body = JSON.stringify({...state(), unfinished: PERSON_SEARCH_AUTORUN.unfinishedMax});
  await tick(slow);
  assert.equal(state().stopped, 'portion_never_finished');
  await start({});
  for (let i = 0; i < PERSON_SEARCH_AUTORUN.movedPortionsMax; i += 1) await tick(answer({ok: true, complete: false, movedSettles: 1}));
  assert.equal(state().stopped, 'not_converging');
}

// ---- 20. a writer between the two reads of a page is not a defect; a stored defect is one (AIR-980, real parity) ----
{
  const KEY = PERSON_SEARCH_PASS_PREFIX + 'autorun.json';
  const file = await staged();
  await applyAll(envOf(file));
  let armed = false, fired = 0, onTerms = async () => {};
  const env = envOf(file, {onQuery: async text => { if (armed && text.includes('FROM person_search_term INDEXED BY person_search_term_by_person WHERE person_id IN')) { armed = false; fired += 1; await new Promise(resolve => setTimeout(resolve, 200)); await onTerms(); } }});
  let at = Date.parse('2026-12-26T09:00:00Z');
  const tick = () => advancePersonSearchAutorun(env, {now: () => at});
  const state = () => JSON.parse(env.BUCKET.objects.get(KEY).body);
  const start = async extra => run(env, await write(env, {mode: 'start', ...extra}), {now: () => at});

  onTerms = () => addAlias(file, H, 'Hong Concurrent');
  const started = await start({});
  const passId = started.body.autorun.passId;
  assert.ok(env.BUCKET.objects.has(PERSON_SEARCH_PASS_PREFIX + passId + '.json'), 'the pass exists before the first portion');
  armed = true;
  // one range of two Persons per portion, so the portion with the race does not reach a settle that would heal it
  const small = () => advancePersonSearchAutorun(env, {now: () => at, operator: (e, a) => personSearchIndexOperator({now: () => at})(e, {...a, limit: 2, pages: 1})});
  await small();
  assert.equal(fired, 1);
  assert.deepEqual([state().running, state().progress.defects.stale, state().progress.pendingRanges > 0], [true, 0, true], JSON.stringify(state()));
  for (let i = 0; i < 20 && state().running; i += 1) await small();
  assert.deepEqual([state().stopped, state().passId, state().progress.gate.ok], ['complete', passId, true], JSON.stringify(state()));

  // stop during the first portion: the pass, its progress and the released lease stay
  onTerms = async () => { await run(env, {mode: 'stop'}, {now: () => at}); };
  const second = (await start({})).body.autorun.passId;
  armed = true;
  await tick();
  assert.deepEqual([state().running, state().stopped, state().passId, state().leaseUntil, state().unfinished, state().progress.examined], [false, 'owner', second, 0, 0, 5], JSON.stringify(state()));
  assert.equal((await start({passId: second})).body.ok, true);
  await tick();
  assert.equal(state().stopped, 'complete');

  // a first portion that throws keeps the pass id
  const third = (await start({})).body.autorun.passId;
  await advancePersonSearchAutorun(env, {now: () => at, operator: async () => { throw new Error('boom'); }});
  assert.deepEqual([state().stopped, state().passId], ['unknown_error', third]);

  // resume after each stop that leaves the pass clean
  const stops = {
    owner: async () => { await run(env, {mode: 'stop'}); },
    overloaded: async () => { for (let i = 0; i < PERSON_SEARCH_AUTORUN.overloadsMax; i += 1) { at += PERSON_SEARCH_AUTORUN.backoffMs; await advancePersonSearchAutorun(env, {now: () => at, operator: async () => ({body: {ok: false, reason: 'authority_unreadable'}})}); } },
    portion_never_finished: async () => { env.BUCKET.objects.get(KEY).body = JSON.stringify({...state(), unfinished: PERSON_SEARCH_AUTORUN.unfinishedMax}); await tick(); },
    not_converging: async () => { for (let i = 0; i < PERSON_SEARCH_AUTORUN.movedPortionsMax; i += 1) await advancePersonSearchAutorun(env, {now: () => at, operator: async () => ({body: {ok: true, complete: false, movedSettles: 1}})}); },
  };
  for (const [reason, stop] of Object.entries(stops)) {
    at = Date.parse('2026-12-27T09:00:00Z');
    assert.equal((await start({passId: third})).body.ok, true, reason);
    await stop();
    assert.equal(state().stopped, reason);
    at = Date.parse('2026-12-27T09:00:00Z');
    assert.equal((await start({passId: third})).body.ok, true, 'resume after ' + reason);
    await tick();
    assert.equal(state().stopped, 'complete', 'resume after ' + reason);
  }

  // the edges of the EPG window
  await start({passId: third});
  for (const [time, runs] of [['15:30:00', false], ['17:29:59', false], ['17:30:00', true]]) {
    at = Date.parse('2026-12-28T' + time + 'Z');
    assert.equal(!!await tick(), runs, time);
  }
  await start({passId: third});
  at = Date.parse('2026-12-28T15:29:59Z');
  assert.ok(await tick(), '15:29:59');

  // a real defect stops, and neither it nor moved pins can be resumed
  exec(file, `UPDATE person_search_sort SET sort_key='zzz' WHERE person_id=${q(P6)}`);
  const broken = (await start({})).body.autorun.passId;
  await tick();
  assert.deepEqual([state().stopped, state().progress.defects.stale], ['defects', 1]);
  assert.equal((await start({passId: broken})).body.reason, 'pass_has_defects');
  await applyAll(env);
  const moved = (await start({})).body.autorun.passId;
  exec(file, MOVE_GENERATION);
  await tick();
  assert.equal(state().stopped, 'pins_moved');
  assert.equal((await start({passId: moved})).body.reason, 'pass_pins_moved');

  // a long healthy run with transient re-checks is not stopped; one range that moves under every read is
  at = Date.parse('2026-12-29T09:00:00Z');
  const recheck = (examined, pendingRanges) => advancePersonSearchAutorun(env, {now: () => at, operator: async () => ({body: {ok: true, complete: false, movedRanges: 1, movedSettles: 0, pendingRanges, counts: {examined, missing: 0, stale: 0, extra: 0, unavailable: 0, retiredWithoutRedirect: 0, strays: 0}}})});
  await start({});
  for (let i = 1; i <= 2 * PERSON_SEARCH_AUTORUN.stalledPortionsMax; i += 1) await recheck(i, 1);
  assert.deepEqual([state().running, state().stalledPortions, state().movedPortions], [true, 0, 0]);
  for (let i = 0; i < PERSON_SEARCH_AUTORUN.stalledPortionsMax; i += 1) await recheck(2 * PERSON_SEARCH_AUTORUN.stalledPortionsMax, 1);
  assert.equal(state().stopped, 'not_converging');

  // a final write that throws loses neither the stop reason nor the counters and back-off
  const failing = () => {
    let puts = 0;
    return {...env, BUCKET: {get: key => env.BUCKET.get(key), put: (key, ...rest) => { if (key === KEY && ++puts === 2) throw new Error('network'); return env.BUCKET.put(key, ...rest); }}};
  };
  await start({});
  await advancePersonSearchAutorun(failing(), {now: () => at, operator: async () => ({body: {ok: false, reason: 'authority_unreadable'}})});
  assert.deepEqual([state().running, state().overloads, state().notBefore, state().portions, state().leaseUntil, state().unfinished], [true, 1, at + PERSON_SEARCH_AUTORUN.backoffMs, 1, 0, 0]);
  at += PERSON_SEARCH_AUTORUN.backoffMs;
  await advancePersonSearchAutorun(failing(), {now: () => at, operator: async () => ({body: {ok: false, reason: 'pins_moved'}})});
  assert.deepEqual([state().running, state().stopped], [false, 'pins_moved']);

  // a state object that cannot be read or written is logged, never silent
  const logged = [], log = console.log;
  console.log = line => logged.push(line);
  await advancePersonSearchAutorun({...env, BUCKET: {get: async () => { throw new Error('network'); }}});
  console.log = log;
  assert.match(logged.join(), /state_unreadable/);
}

process.stdout.write('person-search-index-operator-pass: ok\n');
