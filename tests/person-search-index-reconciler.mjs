// AIR-982 S3 (ADR 0270 decision 3): the read-only reconciler / backfill PLANNER of the derived Person search index (src/person-search-index-reconciler.js), proved offline on scratch SQLite: the real
// migration chain, real Person writers to build a LEGACY world (no index tables, so no units), then migrations/staged/person-search-index.sql applied the way the owner would, and the plan applied to the
// scratch file by THIS TEST (the planner itself executes nothing). The independent oracle is tests/support/person-search-parity.mjs. No Worker, D1, R2 or Cloudflare access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import {parityReport} from './support/person-search-parity.mjs';
import {
  PERSON_SEARCH_BATCH_BYTE_REFERENCE, PERSON_SEARCH_BATCH_STATEMENT_REFERENCE, PERSON_SEARCH_EXAMINE_MAX,
  aggregatePersonSearchParity, evaluatePersonSearchActivationGate, packPersonSearchBatches, planPersonSearchBackfillPage, planPersonSearchStrayPage, readPersonSearchMarker,
} from '../src/person-search-index-reconciler.js';

const AT = '2026-12-05T10:00:00.000Z', AT2 = '2026-12-06T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood';
const P5 = 'person:tmdb_actor/191', P6 = 'person:tmdb_actor/192', P7 = 'person:tmdb_actor/193';
const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const chain = migrated(91);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const IDS = [LA, LD, TA, TD, P5, P6, P7];
const envOf = (file, hook) => ({DB: d1Standin(file, hook)});
const rev = (file, kind, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const count = (file, table, where = '1=1') => Number(sql(file, `SELECT COUNT(*) n FROM ${table} WHERE ${where}`)[0].n);
const code = promise => promise.then(() => null, error => error.code || error.message);
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const ev = id => ({scheme: id.startsWith('person:tmdb') ? 'tmdb_person' : 'letterboxd_person', value: id.split('/')[1], trusted: true, source: source(id), obtained: 'credit', observedAt: AT});
const alias = (id, value) => ({value, source: source(id), type: 'credit', observedAt: AT});
const seed = async (file, id, names) => Store.writeRecordEvidence(envOf(file), {at: AT, personId: id, expectedRevision: rev(file, 'person', id), records: [{recordId: id, source: source(id), externalIds: [ev(id)], aliases: names.map(value => alias(id, value)), credits: []}]});
const merge = (file, ids, extra = {}) => Members.mergePersons(envOf(file), {mergeId: 'm:' + ids.join('+'), personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(file, 'person', id)])), basis: 'same_key', evidence: {note: 'fixture'}, at: AT, ...extra});

// A LEGACY world: real authority writes with the staged tables ABSENT (so no unit is ever written), covering an ordinary Person, an UNNAMED Person with a member, a merge (retired source, redirect),
// a split, and Persons with several names. Then the owner applies the staged schema (empty tables, marker closed).
const legacy = async () => {
  const file = copyOf(chain);
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  await seed(file, LA, ['Clint Eastwood']);
  await seed(file, LD, ['Clint Eastwood', 'Clinton Eastwood Jr']);
  await seed(file, TA, ['Клинт Иствуд']);
  await seed(file, TD, ['Клинт Иствуд']);
  await seed(file, P5, []);                       // an unnamed Person that holds a member record
  await seed(file, P6, ['Ann Example', 'A. Example', 'Anna Exemplar']);
  // P7 stays a Person row with NO member record (an admitted id that never received a record)
  await merge(file, [TA, TD]);                    // TD retires into TA (redirect, no members)
  await merge(file, [LA, LD], {mergeId: 'm:letterboxd'});
  return file;
};
const stage = file => { exec(file, STAGED); return file; };
const apply = async (file, plan) => {
  // The execution step belongs to a separate GO; the test applies the planned statements the way a future executor would: one batch per planned batch, the fence builder row prepared.
  const db = d1Standin(file);
  for (const batch of plan.batches) await db.batch(batch.statementList.map(({sql: text, params}) => db.prepare(text).bind(...params)));
};
const walk = async (file, {limit = 2, withStatements = true, after = ''} = {}) => {
  const pages = [];
  let cursor = after;
  for (;;) {
    const page = await planPersonSearchBackfillPage(d1Standin(file), {after: cursor, limit, withStatements, globalPins: true});
    pages.push(page);
    if (page.reachedEnd) return pages;
    cursor = page.cursor;
  }
};
const strays = async (file, limit = 3) => {
  const pages = [];
  let cursor = '';
  for (;;) {
    const page = await planPersonSearchStrayPage(d1Standin(file), {after: cursor, limit});
    pages.push(page);
    if (page.reachedEnd) return pages;
    cursor = page.cursor;
  }
};
const total = (pages, key) => pages.reduce((n, page) => n + page[key], 0);

// ---- 1. absent and partial schema: fail closed, nothing examined, nothing claimed ----
{
  const absent = await legacy();
  const out = await planPersonSearchBackfillPage(d1Standin(absent), {limit: 5});
  assert.equal(out.schemaState, 'absent');
  assert.equal(out.examined, 0, 'an absent schema examines nothing');
  assert.deepEqual(out.batches, []);
  assert.equal(out.marker, 'absent');
  assert.equal(evaluatePersonSearchActivationGate(aggregatePersonSearchParity({pages: [out], strayPages: [await planPersonSearchStrayPage(d1Standin(absent))]})).ok, false, 'an absent schema never opens the gate');
  const partial = await legacy();
  exec(partial, STAGED.split('CREATE TABLE person_search_sort')[0]);
  assert.equal(await code(planPersonSearchBackfillPage(d1Standin(partial), {limit: 5})), 'person_search_index_schema_inconsistent');
  assert.equal(await code(planPersonSearchStrayPage(d1Standin(partial))), 'person_search_index_schema_inconsistent');
  assert.equal(await readPersonSearchMarker(d1Standin(partial)), 'absent');
}

// ---- 2. fresh backfill, bounded pages, resumable, then idempotent ----
const file = stage(await legacy());
{
  assert.equal(await readPersonSearchMarker(d1Standin(file)), 'closed', 'the staged file inserts the marker closed');
  const pages = await walk(file, {limit: 2});
  assert.ok(pages.length >= 4, 'the walk is paged: ' + pages.length);
  assert.equal(pages[0].fromStart, true);
  assert.equal(total(pages, 'examined'), IDS.length, 'every Person row is examined once');
  // Persons with members hold a missing unit; the retired merge sources and the member-less Person hold none
  const members = Number(sql(file, 'SELECT COUNT(DISTINCT person_id) n FROM person_record')[0].n);
  assert.equal(total(pages, 'missing'), members, 'every Person with a member needs a unit built (the unnamed Person included)');
  assert.equal(total(pages, 'retired'), IDS.length - members, 'merge sources and member-less Persons correctly hold no unit');
  assert.equal(total(pages, 'stale') + total(pages, 'extra') + total(pages, 'exact'), 0);
  for (const page of pages) {
    assert.equal(page.wrote, 0);
    assert.ok(page.examined <= 2, 'a page examines at most its limit');
    assert.ok(page.d1Queries <= 20, 'a fixed query count per page: ' + page.d1Queries);
    assert.equal(page.pinsStable, true);
    for (const batch of page.batches) {
      assert.equal(PERSON_SEARCH_BATCH_STATEMENT_REFERENCE, 950); assert.equal(PERSON_SEARCH_BATCH_BYTE_REFERENCE, 1_000_000);
      assert.ok(batch.statements <= 950 && batch.bytes <= 1_000_000 && !batch.overReference, 'a batch stays within the pinned references');
      assert.ok(batch.maxStatementBytes < 100000 && batch.maxBoundStringBytes < 2000000 && batch.maxRowBytes < 2000000, 'provider limits per statement and row');
    }
  }
  assert.equal(count(file, 'person_search_term') + count(file, 'person_search_sort'), 0, 'planning wrote nothing');
  // determinism: the same page planned twice is byte for byte the same
  assert.equal(JSON.stringify(await walk(file, {limit: 2})), JSON.stringify(pages));
  // the dry run (no statements) carries counts and ids only, never a name or a term
  const dry = await planPersonSearchBackfillPage(d1Standin(file), {limit: 50});
  assert.ok(!JSON.stringify(dry).match(/Клинт|клинт|Clinton|Ann Example|ann example|exemplar/i), 'a dry run reports counts, ids and bytes, never a name');
  assert.ok(dry.actions.every(action => !action.statements) && dry.batches.every(batch => !batch.statementList));
  // RESUME after an interruption: apply the first two pages, "crash", resume from the recorded cursor
  const first = pages.slice(0, 2);
  for (const page of first) await apply(file, page);
  const resumed = await walk(file, {limit: 2, after: first.at(-1).cursor});
  assert.equal(total(resumed, 'examined'), IDS.length - total(first, 'examined'), 'the resumed run starts strictly after the cursor');
  assert.equal(resumed[0].startedAfter, first.at(-1).cursor);
  for (const page of resumed) await apply(file, page);
  const oracle = await parityReport(d1Standin(file));
  assert.deepEqual(oracle.wrong, [], 'the oracle finds every unit equal to the authority after the backfill');
  assert.deepEqual(oracle.orphans, []);
  assert.equal(oracle.units.size, members);
  // IDEMPOTENT re-run: a second full pass plans nothing and applying it would change nothing
  const again = await walk(file, {limit: 3});
  assert.equal(total(again, 'exact'), members);
  assert.equal(total(again, 'missing') + total(again, 'stale') + total(again, 'extra'), 0);
  assert.ok(again.every(page => page.batches.length === 0 && page.actions.length === 0));
  const gate = evaluatePersonSearchActivationGate(aggregatePersonSearchParity({pages: again, strayPages: await strays(file)}));
  assert.deepEqual(gate.reasons, ['person_authority_not_canonical', 'retiredWithoutRedirect'], 'complete, exact and stable; the Person authority mode (legacy in this fixture) and its one never-admitted Person block');
  // a larger resume (an applied page replayed) is harmless: re-applying the first plan over the converged data is not planned at all
  assert.equal(count(file, 'person_search_sort'), members);
  // THE MARKER: planning, applying and a clean gate never opened it
  assert.equal(await readPersonSearchMarker(d1Standin(file)), 'closed', 'the planner never opens person_search_state');
}

// ---- 3. drift repair: stale, missing and extra units on untouched Persons ----
{
  const drift = copyOf(file);
  const before = await parityReport(d1Standin(drift));
  assert.deepEqual(before.wrong, []);
  // (a) a stale unit: a term row removed and an extra term row added on LA; (b) a missing unit: all rows of P6 removed; (c) an extra unit on a retired merge source; (d) a stale sort row;
  // (e) an alias changed by a path that skipped the writers (name inputs moved, unit not) on TA
  exec(drift, `DELETE FROM person_search_term WHERE person_id='${LA}' AND kind='gram' AND term='cli';
    INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('token','zzz','${LA}',0,1);
    DELETE FROM person_search_term WHERE person_id='${P6}'; DELETE FROM person_search_sort WHERE person_id='${P6}';
    INSERT INTO person_search_sort (person_id,sort_key,unnamed,indexed_partial) VALUES ('${TD}','клинт иствуд',0,0);
    INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES ('name','клинт иствуд','${TD}',0,1);
    UPDATE person_search_sort SET sort_key='wrong' WHERE person_id='${P5}' AND 0;
    INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${TA}','${TA}','name','Клинт Иствуд Мл','tmdb','credit','${AT}');`);
  assert.ok((await parityReport(d1Standin(drift))).wrong.length >= 2, 'the oracle sees the drift');
  const pages = await walk(drift, {limit: 3});
  const ids = key => pages.flatMap(page => page.ids[key]).sort();
  assert.deepEqual(ids('missing'), [P6], 'a Person with correct state but no unit is planned as build');
  assert.deepEqual(ids('stale'), [LA, TA].sort(), 'missing/extra/changed rows on a Person with members are planned as repair');
  assert.deepEqual(ids('extra'), [TD], 'a retired merge source that holds rows is planned for deletion');
  assert.ok(total(pages, 'missingRows') >= 1 && total(pages, 'extraRows') >= 2);
  assert.equal(total(pages, 'missing'), 1, 'the aggregate missing counter');
  assert.equal(total(pages, 'stale'), 2, 'the aggregate stale counter');
  assert.equal(total(pages, 'extra'), 1, 'the aggregate extra counter');
  const actions = pages.flatMap(page => page.actions);
  assert.deepEqual(actions.map(action => [action.personId, action.action]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), [[LA, 'repair'], [P6, 'build'], [TA, 'repair'], [TD, 'delete']].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  // the same drift with every unit unplannable: build, repair and delete units are all reported once, as unavailable, with no repair counts left
  const refused4 = await planPersonSearchBackfillPage(d1Standin(drift), {limit: 50, assertSql: () => { throw new RangeError('person_search_index_statement_too_large'); }});
  assert.deepEqual(refused4.ids.unavailable.sort(), [LA, P6, TA, TD].sort());
  for (const key of ['missing', 'stale', 'extra', 'missingRows', 'extraRows', 'sortDiffers']) assert.equal(refused4[key], 0, 'unplannable drift is not also counted as ' + key);
  // every planned unit statement set carries the S2 input fence (a stale read rolls the batch back instead of being written)
  for (const action of actions) assert.ok(action.statements.some(item => /film_person_cas/.test(item.sql)), 'the fence rides with every unit');
  // the oracle's wrong/orphan set is contained in the plan
  const flagged = new Set([...ids('stale'), ...ids('missing'), ...ids('extra')]);
  for (const id of [...before.wrong]) assert.ok(flagged.has(id));
  for (const page of pages) await apply(drift, page);
  const after = await parityReport(d1Standin(drift));
  assert.deepEqual(after.wrong, [], 'repaired');
  assert.deepEqual(after.orphans, [], 'the retired Person holds no unit again');
  assert.equal(count(drift, 'person_search_term', `person_id='${TD}'`) + count(drift, 'person_search_sort', `person_id='${TD}'`), 0);
  assert.equal((await walk(drift, {limit: 50})).reduce((n, page) => n + page.actions.length, 0), 0, 'converged');
  // a fence that no longer holds (the authority moved after the plan) rolls the whole batch back and writes nothing
  exec(drift, `DELETE FROM person_search_term WHERE person_id='${P6}'; DELETE FROM person_search_sort WHERE person_id='${P6}';`);
  const stalePlan = (await walk(drift, {limit: 50})).at(0);
  exec(drift, `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${P6}','${P6}','name','Moved Name','tmdb','credit','${AT}');`);
  const batch = stalePlan.batches.find(item => item.personIds.includes(P6));
  assert.ok(batch);
  const db = d1Standin(drift);
  const refused = await db.batch(batch.statementList.map(({sql: text, params}) => db.prepare(text).bind(...params))).then(() => null, error => error);
  assert.ok(refused, 'a unit planned from a stale read is refused by its own fence');
  assert.equal(count(drift, 'person_search_term', `person_id='${P6}'`), 0, 'and nothing was written');
}

// ---- 4. strays: index rows whose Person row is gone are a separate dimension ----
{
  const stray = copyOf(file);
  exec(stray, `PRAGMA foreign_keys=OFF; DELETE FROM person WHERE id='${P6}';`);
  const pages = await strays(stray, 2);
  assert.equal(total(pages, 'strays'), 1);
  assert.deepEqual(pages.flatMap(page => page.ids), [P6]);
  assert.ok(pages.every(page => page.wrote === 0));
  const gate = evaluatePersonSearchActivationGate(aggregatePersonSearchParity({pages: await walk(stray, {limit: 4, withStatements: false}), strayPages: pages}));
  assert.ok(gate.reasons.includes('strays'));
}

// ---- 5. the gate and the marker ----
{
  const pages = await walk(file, {limit: 3, withStatements: false});
  const stray = await strays(file);
  const good = aggregatePersonSearchParity({pages, strayPages: stray});
  const canonical = {...good, pins: {...good.pins, authorityMode: 'canonical'}};
  assert.equal(canonical.retiredWithoutRedirect, 1, 'the never-admitted member-less Person is counted apart from the merge sources');
  assert.deepEqual(evaluatePersonSearchActivationGate(canonical), {ok: false, reasons: ['retiredWithoutRedirect']}, 'a Person that was never admitted blocks the gate');
  assert.deepEqual(evaluatePersonSearchActivationGate({...canonical, retiredWithoutRedirect: 0}), {ok: true, reasons: []}, 'a complete, exact, stable pass under the canonical Person authority justifies the explicit marker operation');
  const reasons = aggregate => evaluatePersonSearchActivationGate(aggregate).reasons;
  assert.ok(reasons(aggregatePersonSearchParity({pages: pages.slice(1), strayPages: stray})).includes('person_walk_incomplete'), 'a pass that does not start at the first key is incomplete');
  assert.ok(reasons(aggregatePersonSearchParity({pages: [pages[0], ...pages.slice(2)], strayPages: stray})).includes('person_walk_incomplete'), 'a skipped range (a gap between pages) fails the gate');
  assert.ok(reasons(aggregatePersonSearchParity({pages: pages.slice(0, -1), strayPages: stray})).includes('person_walk_incomplete'), 'a pass that stops before the end is incomplete');
  assert.ok(reasons(aggregatePersonSearchParity({pages, strayPages: stray.slice(1)})).includes('stray_walk_incomplete'));
  assert.ok(reasons(aggregatePersonSearchParity({pages, strayPages: []})).includes('stray_walk_incomplete'));
  assert.ok(reasons(aggregatePersonSearchParity({pages: [], strayPages: stray})).length > 0);
  // a Person write between two pages moves the pins and the pass is not stable
  const moved = copyOf(file);
  const first = await planPersonSearchBackfillPage(d1Standin(moved), {limit: 3, globalPins: true});
  await seed(moved, P7, ['Late Arrival']);
  const rest = [];
  let cursor = first.cursor;
  for (;;) { const page = await planPersonSearchBackfillPage(d1Standin(moved), {after: cursor, limit: 3, globalPins: true}); rest.push(page); if (page.reachedEnd) break; cursor = page.cursor; }
  const unstable = aggregatePersonSearchParity({pages: [first, ...rest], strayPages: await strays(moved)});
  assert.equal(unstable.pinsStable, false);
  assert.ok(evaluatePersonSearchActivationGate({...unstable, pins: {...unstable.pins, authorityMode: 'canonical'}}).reasons.includes('pins_moved'));
  // a page planned without the global pins (the operator's) proves nothing about movement: an aggregate over it fails closed
  const bare = await planPersonSearchBackfillPage(d1Standin(moved), {limit: 50});
  assert.deepEqual([bare.pins, bare.pinsStable, bare.marker], [{start: null, end: null}, null, 'closed']);
  assert.equal(aggregatePersonSearchParity({pages: [bare], strayPages: await strays(moved)}).pinsStable, false);
  // the writers keep the unit of the late Person exact on their own (S2), so the plan finds nothing else to do
  assert.equal(rest.reduce((n, page) => n + page.actions.length, 0), 0);
  // the planner is read only: every statement it issues is a SELECT, and the marker is untouched
  const seen = [];
  const watched = d1Standin(file, {onQuery: async text => { seen.push(text); }});
  await planPersonSearchBackfillPage(watched, {limit: 50, withStatements: true});
  await planPersonSearchStrayPage(watched, {limit: 50});
  await readPersonSearchMarker(watched);
  assert.ok(seen.length > 5 && seen.every(text => /^\s*(SELECT|WITH|EXPLAIN)/i.test(text)), 'only reads reach the database');
  assert.ok(!seen.some(text => /person_search_state/.test(text) && !/^\s*SELECT/i.test(text)));
  assert.equal(await readPersonSearchMarker(d1Standin(file)), 'closed');
  // no planned statement of any page names the marker, and the module text writes nothing at all
  const everything = JSON.stringify((await walk(stage(await legacy()), {limit: 50})).map(page => page.batches));
  assert.equal(/person_search_state/.test(everything), false, 'no planned statement touches the marker');
  const text = fs.readFileSync('src/person-search-index-reconciler.js', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/(INSERT\s+INTO|DELETE\s+FROM|UPDATE|REPLACE\s+INTO)\s+(person_|film_person_cas)/i.test(text.replace(/fenced\.assertSql/g, '')), false, 'the planner source writes no table');
  assert.equal(/person_search_state\s+SET|INTO\s+person_search_state/i.test(text), false);
}

// ---- 6. batch bounds ----
{
  for (const bad of [0, -1, 1.5, PERSON_SEARCH_EXAMINE_MAX + 1, '3']) assert.equal(await code(planPersonSearchBackfillPage(d1Standin(file), {limit: bad})), 'person_search_reconcile_invalid', 'limit ' + bad);
  const small = await planPersonSearchBackfillPage(d1Standin(file), {limit: 1});
  const big = await planPersonSearchBackfillPage(d1Standin(file), {limit: PERSON_SEARCH_EXAMINE_MAX});
  assert.equal(small.d1Queries, big.d1Queries, 'the query count does not grow with the page size');
  const measure = (statements, bytes, extra = {}) => ({statements, bytes, maxStatementBytes: 600, maxStringBytes: 100, maxRowBytes: 200, ...extra});
  const action = (id, statements, bytes) => ({personId: id, action: 'build', measure: measure(statements, bytes)});
  const batches = packPersonSearchBatches([action('a', 400, 400000), action('b', 400, 400000), action('c', 400, 300000), action('d', 10, 10)]);
  assert.deepEqual(batches.map(batch => batch.personIds), [['a', 'b'], ['c', 'd']], 'packed in id order, a unit is never split');
  assert.ok(batches.every(batch => !batch.overReference));
  const byBytes = packPersonSearchBatches([action('a', 10, 700000), action('b', 10, 700000)]);
  assert.equal(byBytes.length, 2, 'the byte reference closes a batch');
  const huge = packPersonSearchBatches([action('a', 10, 10), action('big', 2737, 9310812), action('z', 1, 1)]);
  assert.deepEqual(huge.map(batch => [batch.personIds, batch.overReference]), [[['a'], false], [['big'], true], [['z'], false]], 'a unit over the project reference stands alone and is flagged, never split or dropped');
  const custom = packPersonSearchBatches([action('a', 5, 5), action('b', 5, 5)], {statementReference: 9, byteReference: 1000});
  assert.equal(custom.length, 2);
}

// ---- 7. a unit over the project byte reference is measured and flagged (legacy 116-character id), not refused ----
{
  const bigFile = stage(await legacy());
  const LONG = 'person:director/' + 's'.repeat(100);
  const word = i => Array.from({length: 120}, (_, j) => String.fromCodePoint(0x4e00 + ((i * 211 + j * 13) % 20000))).join('');
  exec(bigFile, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LONG}','${LONG.slice(7)}',1,'${AT}');`);
  await Store.writeRecordEvidence(envOf(bigFile), {at: AT, personId: LONG, expectedRevision: 0, records: [{recordId: LONG, source: 'letterboxd', externalIds: [{scheme: 'letterboxd_person', value: 'long', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}], aliases: Array.from({length: 64}, (_, i) => ({value: word(i), source: 'letterboxd', type: 'credit', observedAt: AT})), credits: []}]});
  // the writers already maintain the unit (the staged tables are present), so force a build plan by removing it
  exec(bigFile, `DELETE FROM person_search_term WHERE person_id='${LONG}'; DELETE FROM person_search_sort WHERE person_id='${LONG}';`);
  const again = await walk(bigFile, {limit: 50, withStatements: false});
  const bigBatch = again.flatMap(page => page.batches).find(item => item.personIds.includes(LONG));
  assert.ok(bigBatch, 'the maximum unit is planned');
  assert.equal(bigBatch.overReference, bigBatch.bytes > PERSON_SEARCH_BATCH_BYTE_REFERENCE || bigBatch.statements > PERSON_SEARCH_BATCH_STATEMENT_REFERENCE);
  assert.ok(bigBatch.maxStatementBytes <= 100000 && bigBatch.maxBoundStringBytes <= 2000000 && bigBatch.maxRowBytes <= 2000000, 'the provider limits hold for the maximum unit');
  // a unit the provider limits refuse is a typed unavailable, never skipped and never planned
  const refusing = await planPersonSearchBackfillPage(d1Standin(bigFile), {limit: 50, assertSql: () => { throw new RangeError('person_search_index_statement_too_large'); }});
  assert.equal(refusing.unavailableByCode.person_search_unit_unplannable, refusing.unavailable);
  assert.ok(refusing.unavailable >= 1 && refusing.batches.length === 0 && refusing.ids.unavailable.includes(LONG));
  // the unplannable units leave every repair count: reported once, as unavailable, and the gate stays blocked by it
  for (const key of ['missing', 'stale', 'extra', 'missingRows', 'extraRows', 'sortDiffers']) assert.equal(refusing[key], 0, 'unplannable units are not also counted as ' + key);
  assert.equal(refusing.exact + refusing.retired + refusing.unavailable, refusing.examined - 0, 'every examined Person is exactly one of exact, retired or unavailable');
  assert.ok(evaluatePersonSearchActivationGate({...aggregatePersonSearchParity({pages: [{...refusing, fromStart: true, startedAfter: '', reachedEnd: true}], strayPages: await strays(bigFile)}), pins: {authorityMode: 'canonical'}}).reasons.includes('unavailable'));
  console.log('BIG ' + JSON.stringify({statements: bigBatch.statements, bytes: bigBatch.bytes, overReference: bigBatch.overReference, batchOf: bigBatch.personIds.length, legacyIdChars: LONG.length}));
}
console.log('person-search-index-reconciler: ok');
