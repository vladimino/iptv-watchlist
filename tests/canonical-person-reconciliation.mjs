// AIR-754 (ADR 0236 card S3, ADR 0242): the offline proof of the historical reconciliation and the baseline/causal-delta plan.
// Part 1 is pure (the single resolver, realistic persisted shapes). Part 2 runs the REAL dormant writers (mergePersons, splitPerson) on a scratch sqlite with the 0058 schema and proves
// losslessness, interruption/replay, the delta and the validation query. Nothing here calls Cloudflare, TMDB, a model or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {canonicalPersons} from '../src/domain/canonical-person.js';
import {MERGE_PERSON_CAP} from '../src/domain/canonical-person-membership.js';
import * as R from '../src/domain/canonical-person-reconciliation.js';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';

const AT = '2026-12-05T10:00:00.000Z';
const plain = value => JSON.parse(JSON.stringify(value));
const P = (id, extra = {}) => ({id, original: id.split('/')[1], aliases: [], localization: null, ...extra});
const ev = (recordId, scheme, value, extra = {}) => ({recordId, scheme, value, trusted: true, obtained: 'credit', ...extra});
const bridge = (recordId, scheme, value, extra = {}) => ev(recordId, scheme, value, {obtained: 'bridge', ...extra});
const film = (id, verified = true) => ({id, verified});
const credit = (filmId, personId, role) => ({filmId, personId, role});
const TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n, LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, RL = t => 'person:role/' + t;
const world = (ids, externalIds = [], extra = {}) => ({persons: ids.map(id => P(id)), externalIds, credits: [], films: [], decisions: [], ...extra});
const unitOf = (plan, ...recordIds) => plan.units.find(unit => unit.kind === 'merge' && recordIds.every(id => unit.recordIds.includes(id)));

// ---- 1. realistic persisted scenarios, one plan each ----
{
  // Clint Eastwood: four records (Letterboxd actor/director, TMDB actor/director) joined by a corroborated Wikidata bridge, in the same snapshot as seven other shapes.
  const ids = [
    LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190),            // one human, four records, bridge
    TA(500), TD(500),                                                          // actor/director pair, same native key only
    TA(600), TA(601),                                                          // namesakes: two TMDB people, no evidence
    RL('unknown-extra'),                                                       // missing ids: a keyless record
    LA('b-actor'), TA(700),                                                    // a Letterboxd record and a TMDB record joined by a corroborated imdb key
    TA(800), TA(801), LA('wrong-link'),                                        // a wrong bridge: native 801 asserts 800's id
    TA(900), TA(901), LA('dense-a'), LA('dense-b'), LA('dense-c')              // dense co-credit
  ];
  const externalIds = [
    bridge(LA('clint-eastwood'), 'wikidata', 'Q43203'), ev(TA(190), 'wikidata', 'Q43203', {obtained: 'external_ids'}),
    ev(LA('b-actor'), 'imdb_nm', 'nm0000999'), ev(TA(700), 'imdb_nm', 'nm0000999', {obtained: 'external_ids'}),
    bridge(TA(801), 'tmdb_person', '800'),
    // two distinct native TMDB values asserting one imdb key: a computed conflict, never a join
    ev(TA(600), 'imdb_nm', 'nm0000600', {obtained: 'external_ids'}), ev(TA(601), 'imdb_nm', 'nm0000600', {obtained: 'external_ids'})
  ];
  const films = [film('film:tmdb:1'), film('film:tmdb:2'), film('film:tmdb:3', false)];
  const input = world(ids, externalIds, {
    films,
    persons: ids.map(id => P(id, {original: id === TA(900) || id === TA(901) || id.includes('dense') ? 'Dense Name' : id === TA(600) || id === TA(601) ? 'Same Name' : id.split('/')[1]})),
    // dense co-credit: three Letterboxd records and two TMDB records credited in the same role on the same film under one name
    credits: [credit('film:tmdb:1', TA(900), 'actor'), credit('film:tmdb:1', TA(901), 'actor'), credit('film:tmdb:1', LA('dense-a'), 'actor'), credit('film:tmdb:1', LA('dense-b'), 'actor'), credit('film:tmdb:1', LA('dense-c'), 'actor')]
  });
  const plan = await R.planReconciliation(input, {watermark: {revision: 41, at: AT}});
  assert.deepEqual(plan.watermark, {revision: 41, at: AT});
  assert.ok(/^[0-9a-f]{64}$/.test(plan.snapshot));
  const clint = unitOf(plan, LA('clint-eastwood'));
  assert.deepEqual(plain(clint.recordIds), [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190)].sort());
  assert.equal(clint.basis, 'same_key', 'the strongest provable basis the human carries');
  assert.deepEqual(clint.personIds, clint.recordIds, 'at the baseline every record is its own Person');
  assert.ok(clint.links.some(link => link.basis === 'external_bridge'));
  assert.equal(clint.status, 'ready');
  assert.equal(unitOf(plan, TA(500)).recordIds.length, 2, 'actor and director of one native key: one unit');
  assert.equal(unitOf(plan, LA('b-actor')).basis, 'external_bridge', 'a key obtained from external_ids is a bridge assertion');
  assert.ok(!unitOf(plan, TA(600)) && !unitOf(plan, TA(601)), 'namesakes without evidence are never joined');
  assert.ok(plan.candidates.some(item => item.reason === 'same_name' || item.reason === 'conflicting_keys'), 'the namesakes stay a computed finding');
  assert.ok(!unitOf(plan, RL('unknown-extra')), 'a keyless record with no evidence stays alone');
  assert.ok(!unitOf(plan, TA(801)) && !unitOf(plan, TA(800)), 'a wrong bridge joins nothing: two distinct native TMDB ids are never one human');
  assert.ok(plan.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:800')), 'and is reported as a computed candidate');
  assert.ok(!plan.units.some(unit => unit.recordIds.some(id => id.includes('dense') || id === TA(900) || id === TA(901))), 'dense co-credit is ambiguous: no join is chosen');
  assert.ok(plan.candidates.some(item => item.reason === 'ambiguous_co_credit'));
  // Every unit is bounded here and the totals say what the plan is.
  assert.equal(plan.totals.continuationRequired, 0);
  assert.equal(plan.totals.pendingOwnerSame, 0);
  assert.equal(plan.totals.ready, plan.units.length);
  assert.equal(plan.complete, false, 'ready work is left, so the plan is not complete');
  // The plan is a function of the evidence: input order never matters, and the digest names the snapshot.
  const shuffled = await R.planReconciliation({persons: [...input.persons].reverse(), externalIds: [...externalIds].reverse(), credits: [...input.credits].reverse(), films: [...films].reverse(), decisions: []}, {watermark: {revision: 41, at: AT}});
  assert.deepEqual(plain(shuffled), plain(plan));
  const changed = await R.planReconciliation(world(ids, [...externalIds, ev(TA(500), 'imdb_nm', 'nm1')]), {});
  assert.notEqual(changed.snapshot, plan.snapshot, 'a changed row is a different snapshot');
  // Idempotence over the membership: once the units are applied the same call reports nothing to do and each human as settled.
  const membership = {};
  for (const unit of plan.units) for (const id of unit.recordIds) membership[id] = unit.personIds[0];
  const again = await R.planReconciliation(input, {membership});
  assert.equal(again.totals.ready, 0);
  assert.equal(again.settled.length, plan.units.length);
  assert.equal(again.complete, true);
  // Bounded, resumable work: passes of `batchUnits`, a cursor resumes after any finished unit, finished units never come back.
  const small = await R.planReconciliation(input, {batchUnits: 2});
  assert.deepEqual(small.batches.map(batch => batch.unitIds.length), [2, 1]);
  const first = R.nextBatch(small);
  assert.deepEqual(first.map(unit => unit.unitId), small.batches[0].unitIds);
  const rest = R.nextBatch(small, R.unitOrder(first[first.length - 1]));
  assert.deepEqual(rest.map(unit => unit.unitId), small.batches[1].unitIds);
  assert.deepEqual(R.nextBatch(small, R.unitOrder(rest[rest.length - 1])), []);
  // No unit is ever lost by batching.
  assert.deepEqual(small.batches.flatMap(batch => batch.unitIds).sort(), small.units.map(unit => unit.unitId).sort());
  // The exact writer input.
  const m = R.mergeInput(clint, {revisions: Object.fromEntries(clint.personIds.map(id => [id, 0])), at: AT});
  assert.equal(m.basis, 'same_key');
  assert.deepEqual(m.personIds, clint.personIds);
  assert.throws(() => R.mergeInput(clint, {revisions: {}, at: AT}), /revisions_missing/);
}

// ---- 2. the owner: `same` is pending until the authenticated writer exists, `different` is a constraint ----
{
  const ids = [TA(1), LA('one'), TA(2), LA('two'), RL('x'), RL('y')];
  const sameOnly = world(ids, [], {decisions: [{personIds: [LA('one'), TA(1)], verdict: 'same', at: AT, basis: 'owner_review'}]});
  const plan = await R.planReconciliation(sameOnly);
  assert.equal(plan.units.length, 0, 'no writer can execute an owner same yet');
  assert.equal(plan.pendingOwner.length, 1);
  assert.equal(plan.pendingOwner[0].status, 'pending_owner_same');
  assert.deepEqual(plain(plan.pendingOwner[0].recordIds), [LA('one'), TA(1)].sort());
  assert.equal(plan.totals.pendingOwnerSame, 1);
  assert.equal(plan.complete, false, 'an unexecuted legitimate owner same is never reported as applied');
  // Once the owner join is applied by its own writer the same call settles it.
  const applied = await R.planReconciliation(sameOnly, {membership: {[LA('one')]: TA(1), [TA(1)]: TA(1)}});
  assert.equal(applied.totals.pendingOwnerSame, 0);
  // owner different between two records joined only by a bridge: refused by the resolver, no unit, a candidate
  const bridged = world([TA(10), LA('ten')], [ev(TA(10), 'imdb_nm', 'nm10'), ev(LA('ten'), 'imdb_nm', 'nm10')], {decisions: [{personIds: [LA('ten'), TA(10)], verdict: 'different', at: AT, basis: 'owner_review'}]});
  const refused = await R.planReconciliation(bridged);
  assert.equal(refused.units.length, 0);
  assert.ok(refused.candidates.some(item => item.reason === 'owner_different'));
  // owner different on a shared NATIVE key: informational, never splits the identity
  const native = world([TA(20), TD(20)], [], {decisions: [{personIds: [TA(20), TD(20)], verdict: 'different', at: AT, basis: 'owner_review'}]});
  const info = await R.planReconciliation(native);
  assert.equal(info.units.length, 1);
  assert.ok(info.issues.some(issue => issue.code === 'owner_different_native_key'));
}

// ---- 3. a bound is a continuation, never an exclusion and never "unresolved" ----
{
  const roles = Array.from({length: MERGE_PERSON_CAP + 3}, (_, index) => RL('name-variant-' + String(index).padStart(2, '0')));
  const input = world([...roles, TA(77)], roles.map(id => ev(id, 'imdb_nm', 'nm0000077', {obtained: 'external_ids'})));
  const plan = await R.planReconciliation(input);
  const unit = plan.units.find(item => item.recordIds.length === roles.length);
  assert.ok(unit, 'the human is a unit of the plan, whatever its size');
  assert.equal(unit.status, 'continuation_required');
  assert.equal(unit.exceeds[0].bound, 'persons');
  assert.equal(unit.exceeds[0].cap, MERGE_PERSON_CAP);
  assert.equal(plan.totals.continuationRequired, 1);
  assert.equal(plan.complete, false, 'a refusal by a bound is never completion');
  assert.throws(() => R.mergeInput(unit, {revisions: {}, at: AT}), /not_mergeable/);
  assert.deepEqual(R.nextBatch(plan), [], 'a continuation unit is never offered as ordinary work');
  // The human that fits the bound but has many key rows or credits is classified by the same writer bounds, from the data.
  const rows = Array.from({length: 90}, (_, index) => ev(TA(300), 'wikidata', 'Q' + index, {obtained: 'external_ids'}));
  const heavy = await R.planReconciliation(world([TA(300), TD(300)], rows));
  assert.equal(heavy.units[0].status, 'continuation_required');
  assert.equal(heavy.units[0].exceeds[0].bound, 'keyRows');
}

// ---- 4. the causal delta equals the full recomputation of its closure ----
{
  const ids = [LA('a'), TA(1), TD(1), LA('c'), TA(2), TA(3), TD(3), RL('r1'), RL('r2'), LA('d')];
  const base = world(ids, [ev(LA('a'), 'imdb_nm', 'nm1'), ev(TA(1), 'imdb_nm', 'nm1', {obtained: 'external_ids'}), ev(LA('c'), 'imdb_nm', 'nm2'), ev(TA(2), 'imdb_nm', 'nm2', {obtained: 'external_ids'})]);
  const baseline = await R.planReconciliation(base, {watermark: {revision: 10}});
  // After the baseline: a new bridge row joins TA(3) to LA('d'), and a new row wrongly ties TA(2) to the human of TA(1).
  const later = world(ids, [...base.externalIds, ev(LA('d'), 'wikidata', 'Q9'), ev(TA(3), 'wikidata', 'Q9', {obtained: 'external_ids'}), bridge(TA(2), 'tmdb_person', '1')]);
  const membership = {};
  for (const unit of baseline.units) for (const id of unit.recordIds) membership[id] = unit.personIds[0];
  const changed = [LA('d'), TA(3), TA(2)];
  const closure = R.affectedClosure(later, changed);
  assert.ok(closure.includes(TA(1)) && closure.includes(TD(1)) && closure.includes(LA('c')), 'the closure follows the shared keys transitively');
  assert.ok(!closure.includes(RL('r1')), 'records that share nothing are outside the closure');
  const delta = await R.planDelta(baseline, later, changed, {membership});
  const full = await R.planReconciliation(later, {membership});
  const within = new Set(closure);
  const restrict = list => list.filter(unit => unit.recordIds.every(id => within.has(id))).map(unit => unit.unitId).sort();
  assert.deepEqual(delta.units.map(unit => unit.unitId).sort(), restrict(full.units), 'delta = full recomputation restricted to the closure');
  assert.deepEqual(plain(delta.candidates), plain(full.candidates.filter(item => (item.personIds || []).every(id => within.has(id)))));
  assert.ok(delta.closure.records < ids.length, 'the delta is bounded by the closure, not by the whole set');
  assert.ok(delta.units.some(unit => unit.recordIds.includes(LA('d')) && unit.recordIds.includes(TA(3))), 'the new join is a unit');
  assert.ok(delta.retired.length > 0 && delta.retired.every(id => baseline.units.some(unit => unit.unitId === id)), 'a baseline unit whose evidence changed is retired, never executed stale');
  assert.equal(delta.baselineSnapshot, baseline.snapshot);
  assert.notEqual(delta.snapshot, baseline.snapshot);
}

// ---- 5. a Person that spans two humans is corrected by a native-closed split ----
{
  // A wrong cross-source link merged B (native 191, actor and director) into A (native 190) earlier; no evidence supports it.
  const ids = [TA(190), TD(190), TA(191), TD(191)];
  const input = world(ids, []);
  const membership = {[TA(190)]: TA(190), [TD(190)]: TA(190), [TA(191)]: TA(190), [TD(191)]: TA(190)};
  const plan = await R.planReconciliation(input, {membership});
  const split = plan.units.find(unit => unit.kind === 'split');
  assert.ok(split, 'a Person holding two humans is a split unit');
  assert.equal(split.personId, TA(190));
  assert.deepEqual(plain(split.parts.map(part => part.recordIds)), [[TA(190), TD(190)], [TA(191), TD(191)]], 'native-closed: an actor/director pair is never torn apart');
  const calls = R.splitInputs(split, {revision: 3, at: AT});
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0].separate), [TA(191), TD(191)]);
  assert.equal(calls[0].expectedRevision, 3);
  const validation = await R.validateReconciliation(input, membership);
  assert.equal(validation.ok, false);
  assert.equal(validation.checks.find(check => check.name === 'no_person_spans_two_humans').ok, false);
}

// ---- 6. validation: competing effective owners and an unmapped record ----
{
  const input = world([TA(5), TD(5)], []);
  const split = {[TA(5)]: TA(5), [TD(5)]: TD(5)};
  const result = await R.validateReconciliation(input, split);
  assert.equal(result.checks.find(check => check.name === 'zero_competing_effective_owners').ok, false, 'one native key on two Persons is a competing owner');
  assert.equal(result.checks.find(check => check.name === 'no_unexecuted_merge').ok, false);
  const healed = await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)});
  assert.equal(healed.ok, true);
  assert.deepEqual(plain(healed.claims), {'tmdb_person:5': TA(5)});
  const lost = await R.validateReconciliation(input, {[TA(5)]: TA(5)});
  assert.equal(lost.checks.find(check => check.name === 'every_record_has_one_person').ok, false, 'a record with no Person is a lost record');
  const a = {records: [{recordId: 'r', personId: 'p1'}], externalIds: [], aliases: [{recordId: 'r', value: 'x'}], credits: []};
  const moved = {...a, records: [{recordId: 'r', personId: 'p2'}]};
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {facts: {before: a, after: moved}})).checks.at(-1).ok, true, 'membership may move, data may not');
  const lostAlias = {...a, aliases: []};
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {facts: {before: a, after: lostAlias}})).checks.at(-1).ok, false, 'a lost alias fails the lossless check');
}

// ---- 7. the derived models are the SAME resolver: a plan never decides identity itself ----
{
  const ids = [LA('x'), TA(42), TD(42)];
  const rows = [bridge(LA('x'), 'tmdb_person', '42')];
  const direct = canonicalPersons({persons: ids.map(id => P(id)), externalIds: rows});
  const plan = await R.planReconciliation(world(ids, rows));
  assert.deepEqual(plain(plan.units[0].recordIds), plain(direct.humans[0].memberIds));
}


// ---- 8. the property: the delta of any changed set equals the full recomputation of its closure (deterministic pseudo-random worlds) ----
{
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 40; round += 1) {
    const ids = [];
    for (let i = 0; i < 12; i += 1) ids.push(['tmdb_actor', 'tmdb_director', 'actor', 'director', 'role'][rnd(5)] === 'role' ? RL('r' + round + '-' + i) : [TA, TD, LA, LD][rnd(4)](rnd(5) + '-' + (i % 3)));
    const unique = [...new Set(ids)];
    const rows = [];
    for (let i = 0; i < 10; i += 1) rows.push(ev(unique[rnd(unique.length)], ['imdb_nm', 'wikidata', 'tmdb_person', 'letterboxd_person'][rnd(4)], ['nm1', 'nm2', 'Q1', '1', '2', 'x'][rnd(6)], {obtained: ['bridge', 'external_ids', 'credit'][rnd(3)], trusted: rnd(6) !== 0}));
    const credits = [];
    for (let i = 0; i < 6; i += 1) credits.push(credit('film:tmdb:' + rnd(3), unique[rnd(unique.length)], ['actor', 'director'][rnd(2)]));
    const input = world(unique, rows.filter(row => ['imdb_nm', 'wikidata'].includes(row.scheme) || row.recordId.includes('/')), {credits, films: [film('film:tmdb:0'), film('film:tmdb:1'), film('film:tmdb:2')], persons: unique.map(id => P(id, {original: 'Name ' + rnd(3)}))});
    const full = await R.planReconciliation(input);
    const changed = unique.filter(() => rnd(4) === 0);
    const closure = new Set(R.affectedClosure(input, changed));
    const delta = await R.planDelta(null, input, changed);
    assert.deepEqual(delta.units.map(unit => unit.unitId).sort(), full.units.filter(unit => unit.recordIds.every(id => closure.has(id))).map(unit => unit.unitId).sort(), 'round ' + round);
    // The structural bound (no census needed): two distinct native values of one scheme are never one human, so a human holds at most one TMDB native value and one Letterboxd native value, i.e. at most four native
    // records (actor and director of each), whatever the evidence. Only keyless `person:role/` records can add members, and they join only by an explicit bridge row.
    const model = canonicalPersons({persons: input.persons, externalIds: input.externalIds, credits: input.credits, films: input.films, decisions: []});
    for (const human of model.humans) {
      const nativeIds = human.memberIds.filter(id => !id.startsWith('person:role/'));
      assert.ok(new Set(nativeIds.filter(id => id.startsWith('person:tmdb_')).map(id => id.split('/')[1])).size <= 1, 'round ' + round + ': one TMDB native value per human');
      assert.ok(new Set(nativeIds.filter(id => !id.startsWith('person:tmdb_')).map(id => id.split('/')[1])).size <= 1, 'round ' + round + ': one Letterboxd native value per human');
      assert.ok(nativeIds.length <= 4, 'round ' + round + ': at most four native records per human');
    }
    // closure is closed: no unit of the full plan straddles its boundary
    assert.ok(!full.units.some(unit => unit.recordIds.some(id => closure.has(id)) && unit.recordIds.some(id => !closure.has(id))), 'round ' + round + ': a human never straddles the closure');
  }
}

// ---- 9. the REAL writers on the real schema: baseline, interruption, replay, delta, correction, validation ----
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const nativeRow = id => ({scheme: id.startsWith('person:tmdb') ? 'tmdb_person' : 'letterboxd_person', value: id.split('/')[1]});
const ALL = [
  LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190),
  TA(500), TD(500), LA('b-actor'), TA(700), LA('c-actor'), TA(710),
  TA(600), TA(601), RL('alone'),
  LA('w-actor'), TA(810)
];
const newWorld = () => {
  const file = copyOf(chain);
  exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}'),('film:tmdb:3',1,NULL,'${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${[...ALL, LD('b-actor'), TA(720), TA(721)].map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  `);
  return file;
};
const NAMES = {[LD('b-actor')]: 'B Actor', [LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Клинт Иствуд', [TD(190)]: 'Clint Eastwood', [LA('c-actor')]: 'Co Credit', [TA(710)]: 'Co Credit', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};
// Each legacy record becomes its own Person with its native key, a name, and credits of several sources; extra rows are bridge assertions.
const addRecord = (file, id, {rows = [], credits = []} = {}) => Store.writeRecordEvidence(envOf(file), {
  at: AT, personId: id, expectedRevision: rev(file, id),
  records: [{recordId: id, source: source(id), externalIds: [{...(id.startsWith('person:role/') ? [] : [nativeRow(id)])[0] ?? {}, ...(id.startsWith('person:role/') ? {} : {trusted: true, source: source(id), obtained: 'credit', observedAt: AT})}].filter(row => row.scheme).concat(rows.map(row => ({trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT, ...row}))), aliases: [{value: NAMES[id] ?? id.split('/')[1], source: source(id), type: 'credit', observedAt: AT}], credits: credits.map((item, index) => ({filmId: item.filmId, role: item.role, source: item.source ?? source(id), sourceOrdinal: item.ordinal ?? index, observedAt: AT}))}]
});
const readInput = file => {
  const persons = sql(file, 'SELECT record_id FROM person_record ORDER BY record_id').map(row => ({id: row.record_id, original: null, aliases: [], localization: null}));
  const byId = new Map(persons.map(person => [person.id, person]));
  for (const row of sql(file, "SELECT record_id,value FROM person_record_alias WHERE kind='name' ORDER BY record_id,value")) byId.get(row.record_id)?.aliases.push({kind: 'name', value: row.value});
  return {
    persons,
    externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id ORDER BY record_id,scheme,value').map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
    credits: sql(file, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record ORDER BY film_id,record_id,role').map(row => ({filmId: row.film_id, personId: row.record_id, role: row.role})),
    films: sql(file, 'SELECT id,canonical_identity FROM film ORDER BY id').map(row => ({id: row.id, verified: /^tmdb(_tv)?:[0-9]+$/.test(row.canonical_identity ?? '')})),
    decisions: []
  };
};
const readMembership = file => Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
const readFacts = file => ({
  records: sql(file, 'SELECT record_id,source FROM person_record ORDER BY record_id'),
  externalIds: sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json FROM person_record_external_id ORDER BY record_id,scheme,value'),
  aliases: sql(file, 'SELECT record_id,kind,value,source FROM person_record_alias ORDER BY record_id,kind,value,source'),
  credits: sql(file, 'SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record ORDER BY film_id,record_id,role,source,source_ordinal')
});
const counts = file => Object.fromEntries(Object.entries(R.RECONCILIATION_COUNT_SQL).map(([name, query]) => [name, Number(sql(file, query)[0].n)]));
const violations = file => Object.fromEntries(Object.entries(R.RECONCILIATION_VALIDATION_SQL).map(([name, query]) => [name, Number(sql(file, query)[0].n)]));
const code = promise => promise.then(() => null, error => error.code || error.message);
const applyUnit = (file, unit, at = AT) => {
  if (unit.kind === 'merge') return Members.mergePersons(envOf(file), R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(file, id)])), at}));
  return Promise.all(R.splitInputs(unit, {revision: rev(file, unit.personId), at}).map(call => Members.splitPerson(envOf(file), call)));
};

const file = newWorld();
await addRecord(file, LA('clint-eastwood'), {rows: [{scheme: 'wikidata', value: 'Q43203', obtained: 'bridge'}], credits: [{filmId: 'film:tmdb:1', role: 'actor'}, {filmId: 'film:tmdb:2', role: 'actor'}]});
await addRecord(file, LD('clint-eastwood'), {credits: [{filmId: 'film:tmdb:2', role: 'director'}]});
await addRecord(file, TA(190), {rows: [{scheme: 'wikidata', value: 'Q43203'}], credits: [{filmId: 'film:tmdb:1', role: 'actor'}, {filmId: 'film:tmdb:2', role: 'actor', source: 'letterboxd'}, {filmId: 'film:tmdb:3', role: 'actor'}]});
await addRecord(file, TD(190), {credits: [{filmId: 'film:tmdb:2', role: 'director'}]});
await addRecord(file, TA(500), {credits: [{filmId: 'film:tmdb:1', role: 'actor'}]});
await addRecord(file, TD(500), {credits: [{filmId: 'film:tmdb:1', role: 'director'}]});
await addRecord(file, LA('b-actor'), {rows: [{scheme: 'imdb_nm', value: 'nm0000999', obtained: 'bridge'}]});
await addRecord(file, TA(700), {rows: [{scheme: 'imdb_nm', value: 'nm0000999'}]});
await addRecord(file, LA('c-actor'), {credits: [{filmId: 'film:tmdb:1', role: 'actor'}]});
await addRecord(file, TA(710), {credits: [{filmId: 'film:tmdb:1', role: 'actor'}]});
await addRecord(file, TA(600), {credits: [{filmId: 'film:tmdb:2', role: 'actor'}]});
await addRecord(file, TA(601), {credits: [{filmId: 'film:tmdb:2', role: 'actor'}]});
await addRecord(file, RL('alone'));
await addRecord(file, LA('w-actor'), {rows: [{scheme: 'imdb_nm', value: 'nm0000810', obtained: 'bridge'}]});
await addRecord(file, TA(810), {rows: [{scheme: 'imdb_nm', value: 'nm0000810'}]});

const input0 = readInput(file);
const membership0 = readMembership(file);
assert.ok(ALL.every(id => membership0[id] === id), 'the baseline: every record is its own Person');
const facts0 = readFacts(file), counts0 = counts(file);
const plan0 = await R.planReconciliation(input0, {membership: membership0, watermark: {revision: 1, at: AT}, batchUnits: 2});
assert.equal(plan0.units.length, 5, 'Clint (4), the 500 pair, b-actor/700, c-actor/710 by co_credit, w-actor/810');
assert.equal(plan0.totals.continuationRequired, 0);
assert.equal(unitOf(plan0, LA('c-actor')).basis, 'co_credit', 'a keyless-bridge pair joined only by a shared accepted name on a verified film');
assert.ok(!unitOf(plan0, TA(600)), 'namesakes stay apart');
assert.equal((await R.validateReconciliation(input0, membership0)).ok, false, 'before the baseline the validation says what is left');

// INTERRUPTION: the first pass is applied, then the process dies before the second. No unit is half-applied (each writer command is one atomic batch), the plan recomputed from the database offers only what is left,
// and a cursor resumes at the same place.
const pass1 = R.nextBatch(plan0);
assert.equal(pass1.length, 2);
for (const unit of pass1) { const result = await applyUnit(file, unit); assert.equal(result.already, false); }
const resumed = await R.planReconciliation(readInput(file), {membership: readMembership(file), batchUnits: 2});
assert.equal(resumed.units.length, 3, 'only the unexecuted units remain');
assert.deepEqual(resumed.units.map(unit => unit.unitId), plan0.units.filter(unit => !pass1.some(done => done.unitId === unit.unitId)).map(unit => unit.unitId));
assert.deepEqual(R.nextBatch(plan0, R.unitOrder(pass1[pass1.length - 1])).map(unit => unit.unitId), plan0.units.slice(plan0.units.indexOf(pass1[pass1.length - 1]) + 1, plan0.units.indexOf(pass1[pass1.length - 1]) + 3).map(unit => unit.unitId), 'a cursor resumes after the last finished unit');
// REPLAY: the same unit sent again (a crashed operation that did not see its answer) is a proven no-op that cites the stored decision; a stale plan never double-applies.
for (const unit of pass1) {
  const replay = await Members.mergePersons(envOf(file), {mergeId: unit.mergeId, personIds: unit.personIds, expectedRevisions: {}, basis: unit.basis, at: '2027-01-01T00:00:00.000Z'});
  assert.equal(replay.already, true);
}
assert.equal((await applyUnit(file, pass1[0])).already, true, 'a stale copy of an applied unit is a proven no-op, never applied twice');
for (const unit of resumed.units) await applyUnit(file, unit);

// BASELINE COMPLETE, validated against the live state.
const input1 = readInput(file), membership1 = readMembership(file);
const done = await R.planReconciliation(input1, {membership: membership1});
assert.equal(done.totals.ready, 0);
assert.equal(done.complete, true);
const validation = await R.validateReconciliation(input1, membership1, {facts: {before: facts0, after: readFacts(file)}, plan: done});
assert.deepEqual(validation.checks.filter(check => !check.ok), [], 'every check of the validation passes');
assert.equal(validation.ok, true);
assert.deepEqual(counts(file), counts0, 'LOSSLESS: no record, evidence row, alias or credit was created, copied or deleted');
assert.deepEqual(violations(file), Object.fromEntries(Object.keys(R.RECONCILIATION_VALIDATION_SQL).map(name => [name, 0])), 'the validation query finds no violation');
assert.equal(JSON.stringify(readFacts(file)), JSON.stringify(facts0), 'the record-keyed facts are byte-identical (the only thing that moved is the Person)');
const survivor = membership1[LA('clint-eastwood')];
assert.deepEqual(['clint-eastwood'].flatMap(() => [LD('clint-eastwood'), TA(190), TD(190)]).map(id => membership1[id]), [survivor, survivor, survivor], 'four records, one Person');
assert.equal(membership1[TA(600)], TA(600)); assert.equal(membership1[TA(601)], TA(601));
const claimsInDb = Object.fromEntries(sql(file, 'SELECT scheme,value,person_id FROM person_key_claim ORDER BY scheme,value').map(row => [row.scheme + ':' + row.value, row.person_id]));
const derived = R.deriveClaims(input1, membership1).claims;
for (const [key, person] of Object.entries(claimsInDb)) assert.equal(derived[key], person, 'the stored claim equals the claim derived from the membership: ' + key);
assert.equal(claimsInDb['tmdb_person:190'], survivor);
assert.equal(claimsInDb['letterboxd_person:clint-eastwood'], survivor);
const mergeRows = sql(file, "SELECT COUNT(*) n FROM person_merge WHERE kind='merge'")[0].n;
assert.equal(Number(mergeRows), 5, 'the rollback ledger holds one append-only row per unit');
assert.equal(Number(sql(file, 'SELECT COUNT(*) n FROM person_merge_member')[0].n), plan0.units.reduce((sum, unit) => sum + unit.recordIds.length - 1, 0), 'one ledger member row per moved record (the survivor keeps its record)');

// DELTA after the watermark. Three rows arrive: a Letterboxd director record of the b-actor human (joined by its native key), a second TMDB person (720) that asserts the imdb key of the b-actor/700 union,
// and a record (721) that wrongly asserts the native TMDB id 500. The imdb key now has competing plausible targets (two distinct native TMDB ids), so the earlier union is no longer supported: a computed
// candidate, no link. The Person that holds it is corrected by a native-closed split, and only then can the new record join: the plan stages the correction first.
await addRecord(file, LD('b-actor'), {credits: [{filmId: 'film:tmdb:2', role: 'director'}]});
await addRecord(file, TA(720), {rows: [{scheme: 'imdb_nm', value: 'nm0000999'}]});
await addRecord(file, TA(721), {rows: [{scheme: 'tmdb_person', value: '500', obtained: 'bridge'}]});
const input2 = readInput(file), membership2 = readMembership(file);
const changed = [LD('b-actor'), TA(720), TA(721)];
const delta = await R.planDelta(done, input2, changed, {membership: membership2});
const fullLater = await R.planReconciliation(input2, {membership: membership2});
assert.deepEqual(delta.units.map(unit => unit.unitId), fullLater.units.map(unit => unit.unitId), 'the delta is exactly what the full plan still needs');
assert.deepEqual(delta.units.map(unit => [unit.kind, unit.status]), [['split', 'ready'], ['merge', 'blocked_by_split']], 'corrections first; the join waits for its split');
assert.deepEqual(plain(delta.units[0].parts.map(part => part.recordIds)), [[LA('b-actor')], [TA(700)]], 'native-closed parts');
assert.deepEqual(delta.units[1].after, [delta.units[0].unitId]);
assert.ok(delta.closure.records < input2.persons.length, 'bounded by the closure, not by the whole set');
assert.ok(!delta.units.some(unit => unit.recordIds.includes(TA(721))), 'the wrong bridge asserts 500 on a record whose native id is 721: refused, a computed candidate, never a join');
assert.ok(delta.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:500')));
assert.ok(delta.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('imdb_nm:nm0000999')));
assert.equal(delta.totals.ready, 1);
assert.equal(delta.complete, false);
assert.equal(R.nextBatch(delta).length, 1, 'a pass offers the correction only');
await applyUnit(file, delta.units[0]);
const stage2 = await R.planDelta(delta, readInput(file), changed, {membership: readMembership(file)});
assert.deepEqual(stage2.units.map(unit => [unit.kind, unit.status]), [['merge', 'ready']], 'after the correction the join is executable');
assert.deepEqual(plain(stage2.units[0].recordIds), [LA('b-actor'), LD('b-actor')].sort());
await applyUnit(file, stage2.units[0]);
const after2 = await R.validateReconciliation(readInput(file), readMembership(file));
assert.deepEqual(after2.checks.filter(check => !check.ok), [], JSON.stringify(after2.checks.filter(check => !check.ok)));
assert.equal((await R.planReconciliation(readInput(file), {membership: readMembership(file)})).totals.ready, 0, 'the delta is empty after its passes: the loop terminates');
// Rejecting the two wrong rows (per row: no native claim is touched) makes the union of b-actor and 700 supported again, and the next delta joins it.
await Members.rejectKeyRow(envOf(file), {scheme: 'tmdb_person', value: '500', recordId: TA(721), source: 'owner', observedAt: AT, expectedRevisions: {[TA(721)]: rev(file, TA(721))}, at: AT});
await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: 'nm0000999', recordId: TA(720), source: 'owner', observedAt: AT, expectedRevisions: {[TA(720)]: rev(file, TA(720))}, at: AT});
const rejoin = await R.planDelta(stage2, readInput(file), [TA(720), TA(721)], {membership: readMembership(file)});
assert.deepEqual(rejoin.units.map(unit => [unit.kind, unit.status]), [['merge', 'ready']]);
assert.deepEqual(plain(rejoin.units[0].recordIds), [LA('b-actor'), LD('b-actor'), TA(700)].sort());
assert.equal(rejoin.units[0].personIds.length, 2, 'a partially merged human continues from its current Persons, it is not redone');
await applyUnit(file, rejoin.units[0]);
assert.equal(R.deriveClaims(readInput(file), readMembership(file)).competing.length, 0);

// CORRECTION: the bridge that justified a merge is rejected afterwards; the Person now holds two humans, and the plan says so with a native-closed split that the writer executes.
await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: 'nm0000810', recordId: LA('w-actor'), source: 'owner', observedAt: AT, expectedRevisions: {[membership2[LA('w-actor')] === membership2[TA(810)] ? membership2[LA('w-actor')] : LA('w-actor')]: rev(file, readMembership(file)[LA('w-actor')])}, at: AT});
const broken = await R.planReconciliation(readInput(file), {membership: readMembership(file)});
const fix = broken.units.find(unit => unit.kind === 'split');
assert.ok(fix, 'a Person that spans two humans after a rejection is a split unit');
assert.ok((await R.validateReconciliation(readInput(file), readMembership(file))).checks.find(check => check.name === 'no_person_spans_two_humans').ok === false);
await applyUnit(file, fix);
const fixed = await R.validateReconciliation(readInput(file), readMembership(file));
assert.equal(fixed.ok, true, JSON.stringify(fixed.checks.filter(check => !check.ok)));
assert.notEqual(readMembership(file)[LA('w-actor')], readMembership(file)[TA(810)]);
assert.equal(counts(file).records, counts0.records + 3, 'still lossless after delta and correction: only the three new records were added');
assert.equal(counts(file).aliases, counts0.aliases + 3);
assert.equal(Object.values(violations(file)).reduce((sum, n) => sum + n, 0), 0);

// ---- 10. dormancy and bound drift ----
{
  // The plan classifies a unit by the caps of the writer; a changed cap of the writer must change them here (the writer file is the authority).
  const writer = fs.readFileSync('src/canonical-person-membership.js', 'utf8');
  assert.equal(Number(writer.match(/const CREDIT_ROWS_CAP = (\d+);/)[1]), R.WRITER_BOUNDS.credits, 'the co_credit read cap of the writer');
  assert.equal(R.WRITER_BOUNDS.persons, Members.MERGE_PERSON_CAP);
  assert.equal(R.WRITER_BOUNDS.movingRecords, Members.MERGE_RECORD_CAP);
  assert.equal(R.WRITER_BOUNDS.keyRows, Members.KEY_ROWS_CAP);
  assert.equal(R.WRITER_BOUNDS.splitGroups, Members.SPLIT_GROUP_CAP);
  // Offline only: no Worker module, no bundle entry and no route imports the plan (it never runs in production; O2 is a separate, owner-approved operation).
  const bundle = fs.readFileSync('build.mjs', 'utf8');
  const worker = fs.readdirSync('src').filter(name => name.endsWith('.js')).map(name => fs.readFileSync('src/' + name, 'utf8')).join('\n');
  assert.equal(bundle.includes('canonical-person-reconciliation'), false);
  assert.equal(worker.includes('canonical-person-reconciliation'), false);
  const domain = fs.readFileSync('src/domain/canonical-person-reconciliation.js', 'utf8');
  assert.equal(/\b(fetch|env\.|Date\.now|new Date|Math\.random|process\.)/.test(domain.replace(/^\s*\/\/.*$/gm, '')), false, 'pure: no I/O, clock, randomness or environment');
}

console.log('canonical-person-reconciliation: ok');
