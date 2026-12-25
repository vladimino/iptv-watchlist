// AIR-982: the owner-only Person search index operator (MCP tool person_search_index_operator) end to end on scratch SQLite: the real migration chain, real Person writers, the staged schema, then
// dry_run -> apply -> parity -> open_marker -> the shared reader answers name queries. Refusals, concurrent writers, partial failure and resume, and the guards of the marker. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {PERSON_SEARCH_BUILDER_VERSION} from '../src/domain/person-search-index.js';
import {AT, world, canonize, seedPerson, bulkPersons, exec, rows, ownerName, q} from './support/person-search-fixture.mjs';
import {parityReport} from './support/person-search-parity.mjs';
import * as Store from '../src/canonical-person-store.js';
import {planPersonSearchBackfillPage} from '../src/person-search-index-reconciler.js';
import {personSearchResponse} from '../src/person-search-reader.js';
import {personSearchIndexOperator, advancePersonSearchAutorun, PERSON_SEARCH_AUTORUN, PERSON_SEARCH_PASS_PREFIX, PERSON_SEARCH_PASS_RANGES_MAX} from '../src/person-search-index-operator.js';
import {PERSON_SEARCH_MIGRATIONS, personSearchMigrationTargets, readPersonSearchMigrations} from '../src/person-search-migrations.js';
import {PERSON_SEARCH_PINNED_TABLES, personSearchSqlTargets, personSearchSqlTokens, personSearchTableKey, readPersonSearchSchemaPin} from '../src/person-search-schema-pin.js';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
console.log = () => {};
const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const Y = 'person:tmdb_actor/191', P6 = 'person:tmdb_actor/192', P7 = 'person:tmdb_actor/193', H = 'person:actor/hong-gil-dong', NONE = 'person:actor/nameless';
const NAMES = /eastwood|hong|yolkin|exemplar|example|клинт|иствуд|person:|nameless/i;

// A private R2 stand-in: get/put with the conditional options the operator uses.
function bucket() {
  const objects = new Map();
  let etag = 0;
  return {
    objects,
    async get(key) { const stored = objects.get(key); return stored ? {etag: stored.etag, json: async () => JSON.parse(stored.body)} : null; },
    async put(key, body, options = {}) {
      const stored = objects.get(key), only = options.onlyIf || {};
      if (only.etagMatches !== undefined && stored?.etag !== only.etagMatches) return null;
      if (only.etagDoesNotMatch === '*' && stored) return null;
      objects.set(key, {body, etag: 'e' + (++etag)});
      return {etag: 'e' + etag};
    },
  };
}
const envOf = (file, hooks, store = bucket()) => ({DB: d1Standin(file, hooks), BUCKET: store});
const run = (env, args, deps) => personSearchIndexOperator(deps)(env, args);
const count = (file, table) => Number(rows(file, 'SELECT COUNT(*) n FROM ' + table)[0].n);
// The authority trigger allows a new generation only with a mode change: legacy and back to canonical leaves the mode as read and moves the generation by two.
const MOVE_GENERATION = "UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1; UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;";
const marker = file => rows(file, 'SELECT state FROM person_search_state WHERE id=1')[0].state;
const units = file => count(file, 'person_search_term') + count(file, 'person_search_sort');
const rev = (file, id) => Number(rows(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=${q(id)}),0) r`)[0].r);
const addAlias = (file, id, value) => Store.writeRecordEvidence({DB: d1Standin(file)}, {at: '2026-12-22T10:00:00.000Z', personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd', externalIds: [], aliases: [{value, source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});

async function legacyWorld() {
  const file = world();
  await seedPerson(file, Y, ['Yolkin Test']);
  await seedPerson(file, H, ['Hong Gil-dong']);
  await seedPerson(file, NONE, []);
  await seedPerson(file, P6, ['Ann Example', 'Anna Exemplar']);
  await seedPerson(file, P7, ['Clint Eastwood']);
  ownerName(file, P7, 'Клинт Иствуд');
  return file;
}
const staged = async () => { const file = await legacyWorld(); exec(file, STAGED); canonize(file); return file; };
const copy = file => { const target = file.replace(/\.sqlite$/, '-c' + Math.random().toString(36).slice(2) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const pinsOf = async env => (await run(env, {})).body.expect;
const write = async (env, extra) => ({confirmGo: true, requestId: 'request-000001', ...(await pinsOf(env)), ...extra});
const applyAll = async (env, extra = {}) => {
  let after = '', calls = 0;
  for (;;) {
    const out = await run(env, await write(env, {mode: 'apply', after, limit: 2, ...extra}));
    assert.equal(out.status, 200, JSON.stringify(out.body));
    calls += 1;
    if (out.body.reachedEnd) return calls;
    after = out.body.next;
  }
};
const fullPass = async (env, extra = {}, deps) => {
  let out = await run(env, {mode: 'parity', limit: 2, ...extra}, deps), calls = 1;
  while (out.status === 200 && !out.body.complete && calls < 200) { out = await run(env, {mode: 'parity', passId: out.body.passId, limit: 2, ...extra}, deps); calls += 1; }
  return {...out, calls};
};
const open = async (env, passId, deps, extra = {}) => run(env, await write(env, {mode: 'open_marker', passId, ...extra}), deps);
const reader = (file, text) => personSearchResponse({DB: d1Standin(file)}, {q: text}, {requireCanonical: true});

// ---- 1. absent and partial schema: typed refusals, nothing written ----
{
  const file = await legacyWorld(); canonize(file);
  const env = envOf(file);
  const status = await run(env, {});
  assert.equal(status.body.schemaState, 'absent');
  assert.equal(status.body.marker, 'absent');
  for (const mode of ['dry_run', 'parity']) assert.deepEqual([(await run(env, {mode})).status, (await run(env, {mode})).body.reason], [409, 'index_schema_absent'], mode);
  for (const mode of ['apply', 'open_marker']) assert.equal((await run(env, await write(env, {mode}))).body.reason, 'index_schema_absent', mode);
  assert.equal(env.BUCKET.objects.size, 0);
  exec(file, STAGED.split('CREATE TABLE person_search_sort')[0]);
  assert.equal((await run(env, {mode: 'dry_run'})).body.reason, 'index_schema_inconsistent');
  assert.equal((await run(env, await write(env, {mode: 'apply'}))).body.reason, 'index_schema_inconsistent');
}

const base = await staged();

// ---- 2. dry_run: counts and an opaque cursor, never a name or an id, no write ----
{
  const file = copy(base), env = envOf(file);
  const status = await run(env, {mode: 'status'});
  assert.deepEqual([status.body.schemaState, status.body.marker, status.body.authorityMode], ['present', 'closed', 'canonical']);
  assert.equal(status.body.expect.expectedAuthorityGeneration, 1);
  assert.ok(status.body.expect.expectedSchemaVersion > 0);
  const first = await run(env, {mode: 'dry_run', limit: 2});
  assert.equal(first.body.counts.examined, 2);
  assert.equal(first.body.reachedEnd, false);
  const all = await run(env, {mode: 'dry_run', limit: 2, pages: 20});
  assert.equal(all.body.counts.examined, 5);
  assert.equal(all.body.counts.missing, 5);
  assert.equal(all.body.next, null);
  assert.ok(all.body.batches.count >= 3 && all.body.batches.statements > 0);
  const rest = await run(env, {mode: 'dry_run', after: first.body.next, limit: 50});
  assert.equal(rest.body.counts.examined, 3, 'the cursor resumes strictly after the page');
  for (const out of [first, all, rest, status]) assert.ok(!NAMES.test(JSON.stringify(out.body)) && !NAMES.test(Buffer.from(out.body.next || '', 'utf8').toString()), 'no name, term or id in an answer');
  assert.equal(units(file), 0);
  assert.equal(env.BUCKET.objects.size, 0);
  // argument discipline
  for (const [args, reason] of [[{mode: 'nope'}, 'invalid_mode'], [{mode: 'dry_run', limit: 51}, 'invalid_limit'], [{mode: 'dry_run', limit: 0}, 'invalid_limit'], [{mode: 'dry_run', pages: 21}, 'invalid_pages'],
    [{mode: 'dry_run', after: '!!'}, 'invalid_cursor'], [{mode: 'dry_run', after: 'YWJj'}, 'invalid_cursor'], [{mode: 'dry_run', confirmGo: true}, 'argument_not_used_by_mode'], [{mode: 'parity', after: ''}, 'argument_not_used_by_mode']]) {
    assert.deepEqual([(await run(env, args)).status, (await run(env, args)).body.reason], [400, reason], JSON.stringify(args));
  }
}

// ---- 3. apply refusals: every one writes nothing ----
{
  const file = copy(base), env = envOf(file);
  const good = await write(env, {mode: 'apply'});
  const refused = async (args, reason) => { const out = await run(env, args); assert.equal(out.body.reason, reason, JSON.stringify(args)); assert.equal(out.body.writes, 0); assert.equal(units(file), 0, reason); };
  await refused({...good, confirmGo: false}, 'confirm_required');
  await refused({...good, confirmGo: undefined}, 'confirm_required');
  await refused({...good, requestId: 'short'}, 'invalid_request_id');
  await refused({...good, requestId: undefined}, 'invalid_request_id');
  await refused({...good, expectedAuthorityGeneration: undefined}, 'expect_pins_required');
  await refused({...good, expectedSchemaVersion: undefined}, 'expect_pins_required');
  await refused({...good, expectedAuthorityGeneration: 2}, 'authority_generation_moved');
  await refused({...good, expectedSchemaVersion: good.expectedSchemaVersion + 1}, 'schema_version_moved');
  const legacy = await legacyWorld(); exec(legacy, STAGED);
  const legacyEnv = envOf(legacy);
  const out = await run(legacyEnv, await write(legacyEnv, {mode: 'apply'}));
  assert.deepEqual([out.body.reason, out.body.writes, units(legacy)], ['person_authority_not_canonical', 0, 0]);
}

// ---- 4. a pin that moves between the read and the batch is refused inside the batch ----
for (const [label, sqlText] of [['authority generation', MOVE_GENERATION], ['schema version', 'UPDATE schema_contract SET version=version+1 WHERE id=1']]) {
  const file = copy(base);
  let armed = false, moved = false;
  const env = envOf(file, {onBatch: async statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(file, sqlText); moved = true; } }});
  const args = await write(env, {mode: 'apply'});
  armed = true;
  const out = await run(env, args);
  assert.equal(out.body.reason, 'batch_refused_or_unconfirmed', label);
  assert.equal(out.body.settledBatches, 0);
  assert.equal(units(file), 0, label + ': nothing written');
  assert.equal(moved, true, label + ': the pin really moved');
}

// ---- 5. a concurrent writer between the plan and the batch: the S2 input fence rolls the batch back; the next call converges ----
{
  const file = copy(base);
  let armed = false;
  const env = envOf(file, {onBatch: async statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; await addAlias(file, P6, 'Concurrent Alias'); } }});
  const args = await write(env, {mode: 'apply'});
  armed = true;
  const out = await run(env, args);
  assert.deepEqual([out.status, out.body.reason, out.body.next], [409, 'batch_refused_or_unconfirmed', '']);
  const after = await parityReport(d1Standin(file));
  assert.deepEqual(after.wrong, [], 'the only unit is the exact one the writer maintained');
  assert.deepEqual([...after.units], [P6]);
  const again = await run(env, args);
  assert.equal(again.status, 200);
  assert.equal(again.body.counts.exact, 1);
  assert.deepEqual((await parityReport(d1Standin(file))).wrong, []);
}

// ---- 6. partial failure and resume, then idempotent ----
{
  const file = copy(base);
  let writes = 0, failAt = 2;
  const env = envOf(file, {onBatch: statements => { if (!/^\s*SELECT/i.test(statements[0].text) && ++writes === failAt) throw new Error('D1_ERROR: network connection lost'); }});
  const out = await run(env, await write(env, {mode: 'apply', limit: 2, pages: 20}));
  assert.equal(out.body.reason, 'batch_refused_or_unconfirmed');
  assert.equal(out.body.pages, 1, 'one page settled');
  assert.ok(out.body.next, 'the cursor stands after the settled page');
  assert.ok(!NAMES.test(JSON.stringify(out.body)));
  assert.equal(count(file, 'person_search_sort'), 2);
  failAt = -1;
  const rest = await run(env, await write(env, {mode: 'apply', after: out.body.next, limit: 2, pages: 20}));
  assert.equal(rest.body.reachedEnd, true);
  assert.equal(rest.body.counts.examined, 3);
  assert.equal(count(file, 'person_search_sort'), 5);
  const repeat = await run(env, await write(env, {mode: 'apply', limit: 50}));
  assert.deepEqual([repeat.body.counts.exact, repeat.body.batches.count, repeat.body.settledBatches], [5, 0, 0]);
}

// ---- 7. the readback: a batch that "succeeds" but leaves differences does not advance the cursor ----
{
  const file = copy(base), env = envOf(file);
  const real = env.DB.batch.bind(env.DB);
  env.DB.batch = async statements => statements.map(() => ({success: true}));
  const out = await run(env, await write(env, {mode: 'apply', limit: 50}));
  assert.deepEqual([out.status, out.body.reason, out.body.next, out.body.pages], [409, 'readback_differs', '', 0]);
  env.DB.batch = real;
}

// ---- 8. a unit over the batch references needs an explicit acceptance; an unplannable unit stops the page ----
{
  const file = copy(base), env = envOf(file);
  const big = 'person:actor/' + 'x'.repeat(200);
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(big)},${q(big.slice(7))},1,'${AT}'); INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(big)},${q(big)},'letterboxd','${AT}','${AT}');`
    + Array.from({length: 64}, (_, n) => { let state = n + 1; return Array.from({length: 116}, () => String.fromCharCode(0x430 + ((state = (state * 75 + 74) % 65537) % 32))).join(''); })
      .map(value => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(big)},${q(big)},'name',${q(value)},'letterboxd','credit','${AT}');`).join(''));
  const dry = await run(env, {mode: 'dry_run', limit: 50});
  assert.equal(dry.body.counts.overReferenceBatches, 1);
  const refused = await run(env, await write(env, {mode: 'apply', limit: 50}));
  assert.deepEqual([refused.body.reason, units(file)], ['over_reference_batch', 0]);
  const accepted = await run(env, await write(env, {mode: 'apply', limit: 50, acceptOverReference: true}));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

  // the planner reports a unit it cannot plan (a provider limit real data does not reach): the page is not written at all
  const bad = copy(base), badEnv = envOf(bad);
  const planPage = (db, options) => planPersonSearchBackfillPage(db, {...options, assertSql: () => { throw new RangeError('person_search_index_statement_too_large'); }});
  const stop = await run(badEnv, await write(badEnv, {mode: 'apply', limit: 50}), {planPage});
  assert.deepEqual([stop.body.reason, stop.body.counts.unavailable, units(bad)], ['unavailable_units', 5, 0]);
  assert.deepEqual(Object.keys(stop.body.unavailableByCode), ['person_search_unit_unplannable']);
}

// ---- 9. end to end: dry_run -> apply -> parity -> open_marker -> the reader answers name queries ----
const ready = copy(base);
{
  const env = envOf(ready);
  assert.equal((await reader(ready, 'eastwood')).body.reason, 'person_search_index_unbuilt');
  assert.equal(await applyAll(env), 3);
  assert.deepEqual((await parityReport(d1Standin(ready))).wrong, []);
  const pass = await fullPass(env);
  assert.equal(pass.body.complete, true);
  assert.ok(pass.calls >= 3, 'the pass takes several calls: ' + pass.calls);
  assert.deepEqual(pass.body.gate, {ok: true, reasons: []});
  assert.deepEqual([pass.body.counts.examined, pass.body.counts.exact, pass.body.counts.strays], [5, 5, 0]);
  assert.ok(!NAMES.test(JSON.stringify(pass.body)));
  assert.ok([...env.BUCKET.objects.keys()].every(key => key.startsWith(PERSON_SEARCH_PASS_PREFIX)));
  assert.equal(marker(ready), 'closed', 'a clean pass opens nothing by itself');
  const unconfirmed = await open(env, pass.body.passId, undefined, {confirmGo: false});
  assert.deepEqual([unconfirmed.body.reason, marker(ready)], ['confirm_required', 'closed']);
  const opened = await open(env, pass.body.passId);
  assert.deepEqual([opened.status, opened.body.marker, opened.body.writes], [200, 'open', 1]);
  assert.deepEqual([(await open(env, pass.body.passId)).body.already, marker(ready)], [true, 'open']);
  const found = await reader(ready, 'eastwood');
  assert.equal(found.http, 200);
  assert.deepEqual(found.body.items.map(item => item.personId), [P7]);
  assert.deepEqual((await reader(ready, 'клинт')).body.items.map(item => item.personId), [P7]);
}

// ---- 10. writers behind and ahead of the walk: the pass re-walks the moved ranges, completes, and the marker opens on a correct index ----
{
  const file = copy(base), env = envOf(file);
  await applyAll(env);
  const first = await run(env, {mode: 'parity', limit: 2});
  assert.deepEqual([first.body.complete, first.body.counts.examined], [false, 2]);
  await addAlias(file, H, 'Behind Alias');
  await addAlias(file, P7, 'Ahead Alias');
  await seedPerson(file, 'person:actor/aaa-new', ['Newcomer Person']);
  let out = first, calls = 1, moved = 0;
  while (!out.body.complete) { out = await run(env, {mode: 'parity', passId: first.body.passId, limit: 2}); assert.equal(out.status, 200, JSON.stringify(out.body)); moved += out.body.movedRanges; assert.ok(++calls < 20); }
  assert.ok(moved >= 1, 'moved ranges were walked again');
  assert.deepEqual(out.body.gate, {ok: true, reasons: []});
  assert.deepEqual([out.body.counts.examined, out.body.counts.exact], [6, 6], 'counts of a range are replaced, never added twice; a range that grew is cut');
  // a completed pass is settled again on every call
  await addAlias(file, P6, 'After Completion Alias');
  const again = await run(env, {mode: 'parity', passId: first.body.passId, limit: 50});
  assert.deepEqual([again.body.complete, again.body.movedRanges, again.body.counts.examined], [true, 1, 6]);
  // and a writer between completion and opening, and one between the last read and the batch, do not stop the opening
  await addAlias(file, H, 'Before Open Alias');
  let armed = false, raced = 0;
  const racy = envOf(file, {onBatch: async statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; raced += 1; await addAlias(file, P7, 'Racing Alias'); } }}, env.BUCKET);
  const args = await write(racy, {mode: 'open_marker', passId: first.body.passId});
  armed = true;
  const opened = await run(racy, args);
  assert.deepEqual([opened.status, opened.body.marker, raced, marker(file)], [200, 'open', 1, 'open'], JSON.stringify(opened.body));
  assert.deepEqual((await parityReport(d1Standin(file))).wrong, []);
  for (const [text, id] of [['behind', H], ['ahead', P7], ['newcomer', 'person:actor/aaa-new'], ['racing', P7]]) assert.deepEqual((await reader(file, text)).body.items.map(item => item.personId), [id], text);
}

// a hard pin that moves DURING a parity call ends the pass, and a Person that joins a range between its ids and its fingerprint is not lost
{
  const file = copy(base), env = envOf(file);
  await applyAll(env);
  const hook = (target, part, change) => { const prepare = target.DB.prepare.bind(target.DB); let done = false; target.DB.prepare = sql => { if (!done && sql.includes(part)) { done = true; change(); } return prepare(sql); }; };
  const movingFile = copy(file);
  const own = envOf(movingFile, {}, env.BUCKET);
  hook(own, 'AS redirected', () => exec(movingFile, MOVE_GENERATION));
  const stopped = await run(own, {mode: 'parity', limit: 2, pages: 20});
  assert.deepEqual([stopped.status, stopped.body.reason, stopped.body.complete], [409, 'pins_moved', false], JSON.stringify(stopped.body));
  const joining = copy(file), joined = envOf(joining, {}, env.BUCKET);
  hook(joined, 'AS members', () => bulkPersons(joining, [['person:actor/aaa-join', 'Joining Person']]));
  const out = await fullPass(joined);
  assert.deepEqual([out.body.complete, out.body.counts.examined], [true, 6], JSON.stringify(out.body));
}

// the fingerprint of a range is read BEFORE its data: a change between the two reads moves the range (read the other way round, it is absorbed)
{
  const file = copy(base), env = envOf(file);
  await applyAll(env);
  const racing = envOf(file, {}, env.BUCKET), prepare = racing.DB.prepare.bind(racing.DB);
  let first = null, changed = false;
  racing.DB.prepare = sql => {
    const kind = sql.includes('AS redirected') ? 'page' : sql.includes('AS members') ? 'fingerprint' : null;
    if (kind && !first) first = kind;
    else if (kind && kind !== first && !changed) { changed = true; ownerName(file, P6, 'Between The Reads'); exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(P6)}`); }
    return prepare(sql);
  };
  const out = await run(racing, {mode: 'parity', limit: 50, pages: 20});
  assert.deepEqual([changed, out.body.complete, out.body.gate?.reasons], [true, true, ['stale']], JSON.stringify(out.body));
}

// a parity limit that would cut the catalog into too many ranges is refused before anything is stored
{
  const file = copy(base), env = envOf(file);
  bulkPersons(file, Array.from({length: PERSON_SEARCH_PASS_RANGES_MAX}, (_, n) => ['person:actor/many-' + n, 'Many ' + n]));
  const out = await run(env, {mode: 'parity', limit: 1});
  assert.deepEqual([out.status, out.body.reason, out.body.minimumLimit, env.BUCKET.objects.size], [400, 'invalid_limit', 2, 0], JSON.stringify(out.body));
  assert.equal((await run(env, {mode: 'parity', limit: 2})).status, 200);
}

// ---- 11. a change that bumps only a member record moves the holder's range ----
{
  const file = copy(base), env = envOf(file);
  exec(file, `UPDATE person_record SET person_id=${q(P7)} WHERE record_id=${q(P6)}; INSERT INTO person_redirect (from_id,to_person_id,at) VALUES (${q(P6)},${q(P7)},'${AT}');`);
  await applyAll(env);
  const pass = await fullPass(env);
  assert.deepEqual(pass.body.gate, {ok: true, reasons: []});
  ownerName(file, P6, 'Unmaintained Name');
  exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(P6)};`);
  const out = await run(env, {mode: 'parity', passId: pass.body.passId, limit: 2, pages: 20});
  assert.deepEqual([out.body.complete, out.body.gate.reasons], [true, ['stale']], JSON.stringify(out.body));
}

// ---- 12. the gate: partial, dirty, never-admitted and stray; the structure and the sums asserted by the opening batch ----
{
  const file = copy(base), env = envOf(file);
  const dirty = await fullPass(env);
  assert.deepEqual(dirty.body.gate.reasons, ['missing']);
  assert.deepEqual([(await open(env, dirty.body.passId)).body.reason, (await open(env, dirty.body.passId)).body.gate], ['gate_refused', ['missing']]);
  await applyAll(env);
  const partial = await run(env, {mode: 'parity', limit: 2});
  assert.equal(partial.body.gate, null);
  assert.deepEqual((await open(env, partial.body.passId)).body.gate, ['person_walk_incomplete', 'stray_walk_incomplete']);
  for (const extra of [{after: 'x'}, {counts: {}}, {cursor: 'x'}, {complete: true}]) assert.equal((await run(env, {mode: 'parity', passId: partial.body.passId, ...extra})).body.reason, 'argument_not_used_by_mode');
  for (const passId of [undefined, 'x', '../' + 'a'.repeat(33)]) assert.equal((await open(env, passId)).body.reason, 'invalid_pass_id');
  assert.equal((await open(env, '00000000-0000-0000-0000-000000000000')).body.reason, 'pass_unknown');
  assert.equal((await run(env, {mode: 'parity', passId: '00000000-0000-0000-0000-000000000000'})).body.reason, 'pass_unknown');
  assert.equal(marker(file), 'closed');
  const clean = await fullPass(env);
  assert.deepEqual(clean.body.gate, {ok: true, reasons: []});
  const later = {now: () => Date.parse(clean.body.completedAt) + 60 * 60 * 1000 + 1};
  assert.equal((await open(env, clean.body.passId, later)).body.reason, 'pass_expired');

  // derived rows damaged out of band after the pass: no fingerprint moves, the structural assertion refuses
  for (const [damage, broken] of [['DELETE FROM person_search_sort WHERE person_id=' + q(P6), 'record_without_unit'], ['DELETE FROM person_search_term WHERE person_id=' + q(P6), 'named_unit_without_terms']]) {
    const hurt = copy(file);
    exec(hurt, damage);
    const out = await open(envOf(hurt, {}, env.BUCKET), clean.body.passId);
    assert.deepEqual([out.body.reason, out.body.broken, out.body.failureClass, marker(hurt)], ['index_structure_broken', [broken], 'fence', 'closed'], JSON.stringify(out.body));
  }
  const ghost = copy(file);
  exec(ghost, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/zz-ghost','zz',1,'${AT}');`);
  const ghostEnv = envOf(ghost, {}, env.BUCKET);
  assert.equal((await run(ghostEnv, {mode: 'dry_run', pages: 20})).body.counts.retiredWithoutRedirect, 1);
  assert.deepEqual((await open(ghostEnv, clean.body.passId)).body.gate, ['retiredWithoutRedirect']);
  const ghostPass = await run(ghostEnv, {mode: 'parity', limit: 50, pages: 20});
  assert.deepEqual([ghostPass.body.counts.retiredWithoutRedirect, ghostPass.body.gate.reasons], [1, ['retiredWithoutRedirect']]);
  exec(ghost, `INSERT INTO person_search_sort (person_id,sort_key,unnamed,indexed_partial) VALUES ('person:actor/zz-ghost','',1,0);`);
  const extra = await open(ghostEnv, clean.body.passId);
  assert.equal(extra.body.reason, 'gate_refused', 'the re-walk sees the unit of a Person without a record');
  const stray = copy(file);
  exec(stray, `PRAGMA foreign_keys=OFF; INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','x','person:actor/zz-gone',0,1);`);
  const strayEnv = envOf(stray, {}, env.BUCKET);
  assert.deepEqual((await open(strayEnv, clean.body.passId)).body.gate, ['strays']);
  assert.deepEqual((await run(strayEnv, {mode: 'parity', limit: 50, pages: 20})).body.gate.reasons, ['strays']);

  // a writer that moves before every batch: three attempts, then a typed refusal
  {
    const busy = copy(file);
    let always = 0;
    const stuck = envOf(busy, {onBatch: statements => { if (!/^\s*SELECT/i.test(statements[0].text)) { always += 1; exec(busy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(H)}`); } }}, env.BUCKET);
    const refused = await run(stuck, await write(stuck, {mode: 'open_marker', passId: clean.body.passId}));
    assert.deepEqual([refused.body.reason, refused.body.failureClass, refused.body.attempt, always, marker(busy)], ['batch_refused_or_unconfirmed', 'fence', 3, 3, 'closed']);
  }
  // the sums alone: each count is asserted by itself
  for (const [label, sql] of [['person count', `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/zz-late','n',1,'${AT}')`], ['record count', `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:actor/yy-extra',${q(P6)},'letterboxd','${AT}','${AT}')`], ['revision sum', `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(P6)}`]]) {
    const late = copy(file);
    if (label === 'record count') exec(late, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/yy-extra','yy',1,'${AT}'); INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:actor/yy-extra',${q(P6)},'${AT}')`);
    const own = envOf(late);
    const pass = await fullPass(own);
    let fired = 0;
    const racy = envOf(late, {onBatch: statements => { if (!/^\s*SELECT/i.test(statements[0].text) && !fired++) exec(late, sql); }}, own.BUCKET);
    const out = await run(racy, await write(racy, {mode: 'open_marker', passId: pass.body.passId}));
    assert.ok(fired >= 1 && (out.body.attempt === undefined) && (out.status === 200 ? fired === 2 : marker(late) === 'closed'), label + ' ' + JSON.stringify(out.body));
  }
  for (const [label, sql, reason] of [['generation', MOVE_GENERATION, 'pins_moved_since_pass'], ['schema', 'UPDATE schema_contract SET version=version+1 WHERE id=1', 'pins_moved_since_pass'], ['hold', "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1", 'film_person_held']]) {
    const racy = copy(file);
    let armed = false, changed = false;
    const racyEnv = envOf(racy, {onBatch: statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(racy, sql); changed = true; } }}, env.BUCKET);
    const args = await write(racyEnv, {mode: 'open_marker', passId: clean.body.passId});
    armed = true;
    const out = await run(racyEnv, args);
    assert.deepEqual([out.body.reason, changed, marker(racy)], [reason, true, 'closed'], label);
  }
  // a batch that "succeeds" without opening, and a missing marker row
  const fake = copy(file), fakeEnv = envOf(fake, {}, env.BUCKET);
  fakeEnv.DB.batch = async statements => statements.map(() => ({success: true}));
  assert.equal((await open(fakeEnv, clean.body.passId)).body.reason, 'readback_unproven');
  exec(fake, 'DELETE FROM person_search_state');
  assert.equal((await open(fakeEnv, clean.body.passId)).body.reason, 'marker_absent');
  assert.equal(marker(file), 'closed');
}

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

// Anything that can reach a verdict ends the pass: a redefinition of a pinned table, its index or trigger (with no version move), a trigger elsewhere that writes one, a migration that writes one, a
// version this code does not know.
{
  for (const sql of [
    'ALTER TABLE person_record_alias ADD COLUMN extra TEXT',
    'DROP INDEX person_record_by_person',
    'CREATE INDEX person_dimension_probe ON person_dimension (updated_at)',
    'CREATE TRIGGER probe_on_dimension AFTER UPDATE ON person_dimension BEGIN SELECT 1; END',
    'DROP TRIGGER person_record_immutable',
    'CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_writes AFTER INSERT ON probe BEGIN DELETE FROM person_localization_source WHERE person_id=new.id; END',
    'UPDATE schema_contract SET version=' + (LATEST + 1) + ' WHERE id=1',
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
  // unrelated DDL with no version move changes nothing
  const file = copy(v104), {env, passId} = await startPass(file);
  exec(file, "CREATE TABLE probe (id TEXT, kind TEXT CHECK (kind='person')); CREATE INDEX probe_index ON probe (id)");
  assert.equal((await resume(env, passId)).body.complete, true);
}

// A checkpoint of the code before this pin (the global version, no digest), ended by nothing but 0105, resumes with what it had walked.
{
  const legacy = async (change = () => {}, sql = numbered(105), deps) => {
    const file = copy(v104), {env, passId, key} = await startPass(file);
    exec(file, sql);
    // what the old operator stored on its refusal
    rewrite(env, key, pass => { delete pass.hard.schemaDigest; pass.pinsStable = false; change(pass); });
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
  // a pass of the current code that ended stays ended
  const file = copy(v104), {env, passId, key} = await startPass(file);
  exec(file, numbered(105));
  rewrite(env, key, pass => { pass.pinsStable = false; });
  assert.equal((await resume(env, passId)).body.reason, 'pins_moved');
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

// ---- 17. reading SQL: every spelling of a written table; what cannot be read ends a pass; cascades; duplicate numbers ----
{
  for (const [sql, table] of [
    ['DELETE FROM"person";', 'person'], ['INSERT INTO[person_record] (record_id) VALUES (1)', 'person_record'], ['UPDATE`person` SET id=id', 'person'], ['UPDATE OR IGNORE"person" SET id=id', 'person'],
    ['UPDATE main . person SET id=id', 'person'], ['UPDATE "main"."person" SET id=id', 'person'], ['ALTER TABLE"person" ADD COLUMN x', 'person'], ['DELETE/* c */FROM/**/person', 'person'],
    ['DELETE -- c\n FROM\n-- d\nperson', 'person'], ['INSERT OR REPLACE INTO person VALUES (1)', 'person'], ["DELETE FROM 'Person'", 'person'], ['REPLACE INTO"person_dimension" VALUES (1)', 'person_dimension'],
    ['CREATE TABLE IF NOT EXISTS[person] (id)', 'person'], ['ALTER TABLE x RENAME TO"person"', 'person'], ['CREATE INDEX i ON"person"(id)', 'person'],
    ['CREATE TRIGGER t AFTER INSERT ON x BEGIN DELETE FROM"person"; END', 'person'],
  ]) {
    assert.ok(personSearchSqlTargets(sql).targets.includes(table), sql);
    assert.ok(personSearchMigrationTargets(sql).targets.includes(personSearchTableKey(table)), sql);
  }
  assert.deepEqual(personSearchSqlTargets("SELECT 'DELETE FROM person', replace(a,'x','y') -- UPDATE person\n/* DELETE FROM person */").writes, []);
  assert.deepEqual(personSearchSqlTargets('CREATE TRIGGER t BEFORE UPDATE OF id ON x BEGIN INSERT INTO y VALUES (1) ON CONFLICT(a) DO UPDATE SET a=1; END').writes, ['y']);
  for (const sql of ["DELETE FROM 'person", 'UPDATE /* open', 'DELETE FROM (person)', 'INSERT INTO ;']) assert.deepEqual(personSearchMigrationTargets(sql), {targets: null, drops: true}, sql);
  assert.deepEqual(Object.entries(PERSON_SEARCH_MIGRATIONS).filter(([, item]) => !item.targets), [], 'every numbered migration is read');

  const directory = fs.mkdtempSync((process.env.TMPDIR || '/tmp') + '/person-search-migrations-');
  const write2 = (name, sql) => fs.writeFileSync(directory + '/' + name, sql);
  write2('0001_a.sql', 'DELETE FROM person'); write2('0001_b.sql', 'DROP INDEX i; DELETE FROM other'); write2('0002_a.sql', "DELETE FROM 'x"); write2('0002_b.sql', 'SELECT 1');
  const merged = readPersonSearchMigrations(new URL('file://' + directory + '/'));
  assert.deepEqual([merged[1].targets, merged[1].drops, merged[2].targets], [['person', 'other'].map(personSearchTableKey).sort(), true, null]);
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
  exec(cased, 'CREATE INDEX cased_probe ON PERSON_DIMENSION (updated_at)');
  assert.notEqual(await pinOf(), before);
  assert.ok((await namesOf('CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_writes AFTER INSERT ON PROBE BEGIN DELETE FROM"Person_Dimension" WHERE 0; END')).has('probe'));
}

// ---- 18. a definition that changes between the pins of open_marker and its batch rolls the batch back ----
for (const sql of ['CREATE TRIGGER probe_late AFTER UPDATE ON person_dimension BEGIN SELECT 1; END', 'DROP INDEX person_record_by_person', 'CREATE TABLE probe (id TEXT); CREATE TRIGGER probe_late AFTER INSERT ON probe BEGIN DELETE FROM person_localization_source; END']) {
  const file = copy(v104);
  let armed = false;
  const env = envOf(file, {onBatch: statements => { if (armed && !/^\s*SELECT/i.test(statements[0].text)) { armed = false; exec(file, sql); } }});
  const clean = await fullPass(env);
  const args = await write(env, {mode: 'open_marker', passId: clean.body.passId});
  armed = true;
  const out = await run(env, args);
  assert.deepEqual([out.body.reason, marker(file)], ['pins_moved_since_pass', 'closed'], sql);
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

  // overload backs off and stops after three in a row; a success resets the count
  at = NOON + 86400000;
  const overloaded = answer({ok: false, reason: 'read_failed', failureClass: 'overloaded'});
  await tick(overloaded);
  assert.equal(await tick(overloaded), null, 'backing off');
  at += PERSON_SEARCH_AUTORUN.backoffMs; await tick(answer({ok: true, complete: false}));
  assert.equal(state().overloads, 0);
  for (let i = 0; i < 3; i += 1) { at += PERSON_SEARCH_AUTORUN.backoffMs; await tick(overloaded); }
  assert.deepEqual([state().stopped, state().overloads], ['overloaded', 3]);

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
    overloaded: async () => { for (let i = 0; i < 3; i += 1) { at += PERSON_SEARCH_AUTORUN.backoffMs; await advancePersonSearchAutorun(env, {now: () => at, operator: async () => ({body: {ok: false, reason: 'authority_unreadable'}})}); } },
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

process.stdout.write('person-search-index-operator: ok\n');
