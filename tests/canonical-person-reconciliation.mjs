// AIR-754 (ADR 0236 card S3, ADR 0242): the offline proof of the historical reconciliation and the baseline/causal-delta plan.
// Part 1 is pure (the single resolver, realistic persisted shapes). Part 2 runs the REAL dormant writers (mergePersons, splitPerson) on a scratch sqlite with the 0058 schema and proves
// losslessness, interruption/replay, the delta and the validation query. Nothing here calls Cloudflare, TMDB, a model or production.
import {isIndexStatement} from './support/person-search-statements.mjs';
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
  const rest = R.nextBatch(small, R.cursorOf(small, first[first.length - 1]));
  assert.deepEqual(rest.map(unit => unit.unitId), small.batches[1].unitIds);
  assert.deepEqual(R.nextBatch(small, R.cursorOf(small, rest[rest.length - 1])), []);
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
  assert.equal(unit.status, 'ready', 'a human of more Persons than one batch fences is joined in chained steps');
  assert.equal(unit.chained, true);
  assert.equal(unit.personIds.length, MERGE_PERSON_CAP);
  assert.equal(unit.remainingAfter, roles.length - MERGE_PERSON_CAP);
  assert.equal(plan.complete, false, 'a step is never completion');
  assert.equal(R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, 0])), at: AT}).chained, true);
  // The human that fits the bound but has many key rows or credits is classified by the same writer bounds, from the data.
  // A human with many key rows is no longer refused by a COUNT (the writer fences them in one JSON assertion); only the size of the bound list is a limit.
  const rows = Array.from({length: 90}, (_, index) => ev(TA(300), 'wikidata', 'Q' + index, {obtained: 'external_ids'}));
  const heavy = await R.planReconciliation(world([TA(300), TD(300)], rows));
  assert.equal(heavy.units[0].status, 'ready');
  const enormous = Array.from({length: 7000}, (_, index) => ev(TA(301), 'wikidata', 'Q' + String(index).padStart(6, '0'), {obtained: 'external_ids'}));
  const over = await R.planReconciliation(world([TA(301), TD(301)], enormous));
  assert.equal(over.units[0].status, 'continuation_required');
  assert.ok(over.units[0].exceeds.some(item => item.bound === 'paramBytes' && item.list === 'keyRows'), JSON.stringify(over.units[0].exceeds));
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
  const closure = R.affectedClosure(later, changed, {baseline, membership});
  assert.ok(closure.includes(TA(1)) && closure.includes(TD(1)) && closure.includes(LA('c')), 'the closure follows the shared keys transitively');
  assert.ok(!closure.includes(RL('r1')), 'records that share nothing are outside the closure');
  const delta = await R.planDelta(baseline, later, {membership, changedRecordIds: changed});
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
  assert.deepEqual(plain(split.parts), [[TA(190), TD(190)], [TA(191), TD(191)]], 'native-closed: an actor/director pair is never torn apart');
  const call = R.splitInput(split, {revision: 3, at: AT});
  assert.deepEqual(plain(call.separate), [TA(191), TD(191)]);
  assert.equal(call.expectedRevision, 3);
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
  const healed = await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {storedClaims: {'tmdb_person:5': TA(5)}});
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {storedClaims: {}})).checks.find(check => check.name === 'claims_parity').ok, false, 'a missing stored claim fails parity');
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {storedClaims: {'tmdb_person:5': TA(5), 'wikidata:Q1': TA(5)}})).checks.find(check => check.name === 'claims_parity').ok, false, 'an extra stored claim fails parity');
  assert.equal(healed.ok, true);
  assert.deepEqual(plain(healed.claims), {'tmdb_person:5': TA(5)});
  const lost = await R.validateReconciliation(input, {[TA(5)]: TA(5)});
  assert.equal(lost.checks.find(check => check.name === 'every_record_has_one_person').ok, false, 'a record with no Person is a lost record');
  const a = {records: [{recordId: 'r', personId: 'p1'}], externalIds: [], aliases: [{recordId: 'r', value: 'x'}], credits: []};
  const moved = {...a, records: [{recordId: 'r', personId: 'p2'}]};
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {storedClaims: {'tmdb_person:5': TA(5)}, facts: {before: a, after: moved}})).checks.at(-1).ok, true, 'membership may move, data may not');
  const lostAlias = {...a, aliases: []};
  assert.equal((await R.validateReconciliation(input, {[TA(5)]: TA(5), [TD(5)]: TA(5)}, {storedClaims: {'tmdb_person:5': TA(5)}, facts: {before: a, after: lostAlias}})).checks.at(-1).ok, false, 'a lost alias fails the lossless check');
}

// ---- 6b. derived claims respect KEY_FORMS: invalid-form keys are not claimable, stored ones still fail parity ----
{
  const spaced = LA('Ana de Armas');
  const input = world([TA(5), TD(5), spaced, TA(800), TA(801), LA('b-actor'), TA(700)], [
    bridge(TA(801), 'tmdb_person', '800'),
    ev(LA('b-actor'), 'imdb_nm', 'nm0000999'), ev(TA(700), 'imdb_nm', 'nm0000999', {obtained: 'external_ids'}),
    ev(TA(800), 'imdb_nm', 'bad value')
  ]);
  const membership = {[TA(5)]: TA(5), [TD(5)]: TA(5), [spaced]: spaced, [TA(800)]: TA(800), [TA(801)]: TA(801), [LA('b-actor')]: TA(700), [TA(700)]: TA(700)};
  const derived = R.deriveClaims(input, membership);
  assert.equal(derived.claims['tmdb_person:5'], TA(5), 'a valid native pair keeps its claim');
  assert.equal(derived.claims['tmdb_person:800'], TA(800), 'native-first: a bridge row on 801 does not move the native claim');
  assert.equal(derived.claims['imdb_nm:nm0000999'], TA(700), 'a valid bridge claim is preserved');
  assert.ok(!('letterboxd_person:Ana de Armas' in derived.claims), 'a spaced native slug is not a claimable key (KEY_FORMS)');
  assert.ok(!('imdb_nm:bad value' in derived.claims), 'an invalid-form bridge value is not a claimable key');
  assert.ok(!derived.competing.some(item => item.key === 'letterboxd_person:Ana de Armas'), 'an invalid-form native key is not competing either');
  assert.equal(R.compareClaims({...derived.claims}, derived.claims).ok, true);
  const withInvalid = R.compareClaims({...derived.claims, 'letterboxd_person:Ana de Armas': spaced}, derived.claims);
  assert.equal(withInvalid.ok, false, 'an invalid stored claim still fails parity as extra (the stored map is not filtered)');
  assert.deepEqual(withInvalid.extra.map(item => item.key), ['letterboxd_person:Ana de Armas']);
  const missingValid = R.compareClaims({}, derived.claims);
  assert.equal(missingValid.ok, false);
  assert.ok(missingValid.missing.some(item => item.key === 'tmdb_person:5'), 'a missing valid claim still fails');
  const wrongValid = R.compareClaims({...derived.claims, 'tmdb_person:5': TA(800)}, derived.claims);
  assert.equal(wrongValid.ok, false);
  assert.ok(wrongValid.wrong.some(item => item.key === 'tmdb_person:5'), 'a wrong-owner valid claim still fails');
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
    const delta = await R.planDelta(null, input, {changedRecordIds: changed});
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
const storedClaims = file => R.claimMapOf(sql(file, R.RECONCILIATION_CLAIMS_SQL));
const counts = file => Object.fromEntries(Object.entries(R.RECONCILIATION_COUNT_SQL).map(([name, query]) => [name, Number(sql(file, query)[0].n)]));
const violations = file => Object.fromEntries(Object.entries(R.RECONCILIATION_VALIDATION_SQL).map(([name, query]) => [name, Number(sql(file, query)[0].n)]));
const code = promise => promise.then(() => null, error => error.code || error.message);
const applyUnit = (file, unit, at = AT) => {
  if (unit.kind === 'merge') return Members.mergePersons(envOf(file), R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(file, id)])), at}));
  return Members.splitPerson(envOf(file), R.splitInput(unit, {revision: rev(file, unit.personId), at}));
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
assert.equal((await R.validateReconciliation(input0, membership0, {storedClaims: storedClaims(file)})).ok, false, 'before the baseline the validation says what is left');

// INTERRUPTION: the first pass is applied, then the process dies before the second. No unit is half-applied (each writer command is one atomic batch), the plan recomputed from the database offers only what is left,
// and a cursor resumes at the same place.
const pass1 = R.nextBatch(plan0);
assert.equal(pass1.length, 2);
for (const unit of pass1) { const result = await applyUnit(file, unit); assert.equal(result.already, false); }
const resumed = await R.planReconciliation(readInput(file), {membership: readMembership(file), batchUnits: 2});
assert.equal(resumed.units.length, 3, 'only the unexecuted units remain');
assert.deepEqual(resumed.units.map(unit => unit.unitId), plan0.units.filter(unit => !pass1.some(done => done.unitId === unit.unitId)).map(unit => unit.unitId));
assert.deepEqual(R.nextBatch(plan0, R.cursorOf(plan0, pass1[pass1.length - 1])).map(unit => unit.unitId), plan0.units.slice(plan0.units.indexOf(pass1[pass1.length - 1]) + 1, plan0.units.indexOf(pass1[pass1.length - 1]) + 3).map(unit => unit.unitId), 'a cursor resumes after the last finished unit');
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
const validation = await R.validateReconciliation(input1, membership1, {storedClaims: storedClaims(file), facts: {before: facts0, after: readFacts(file)}, plan: done});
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
const delta = await R.planDelta(done, input2, {membership: membership2, changedRecordIds: changed});
const fullLater = await R.planReconciliation(input2, {membership: membership2});
assert.deepEqual(delta.units.map(unit => unit.unitId), fullLater.units.map(unit => unit.unitId), 'the delta is exactly what the full plan still needs');
// The Person of b-actor/700 now holds records of two humans of the FULL model. The writer judges a split by what it can READ: separating b-actor would leave it joined to the neighbour 720 (shared imdb key), which
// the writer refuses; separating 700 instead (two distinct native TMDB ids never join) is exact and accepted, so the planner keeps b-actor and moves 700. The join of the new record waits behind it.
assert.deepEqual(delta.units.map(unit => [unit.kind, unit.status]), [['split', 'ready'], ['merge', 'blocked_by_split']], 'corrections first; the join waits for its split');
assert.deepEqual(plain(delta.units[0].separate), [TA(700)], 'the planner chose the part the writer can prove');
assert.deepEqual(delta.units[1].after, [delta.units[0].unitId]);
assert.ok(delta.closure.records < input2.persons.length, 'bounded by the closure, not by the whole set');
assert.ok(!delta.units.some(unit => unit.recordIds.includes(TA(721))), 'the wrong bridge asserts 500 on a record whose native id is 721: refused, a computed candidate, never a join');
assert.ok(delta.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:500')));
assert.ok(delta.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('imdb_nm:nm0000999')));
assert.equal(delta.totals.ready, 1);
assert.equal(delta.scope, 'closure');
assert.equal('complete' in delta, false, 'a delta never claims completion');
assert.equal(R.nextBatch(delta).length, 1, 'a pass offers the correction only');
// The REAL writer agrees: the forced alternative (separating b-actor) is refused and nothing moves; the planned command commits.
const before = JSON.stringify(readMembership(file));
const refusal = await code(Members.splitPerson(envOf(file), R.splitInput({...delta.units[0], separate: [LA('b-actor')]}, {revision: rev(file, delta.units[0].personId), at: AT})));
assert.ok(refusal, 'the writer refuses the split the planner did not choose: ' + refusal);
assert.equal(JSON.stringify(readMembership(file)), before, 'a refused command changed nothing');
await applyUnit(file, delta.units[0]);
assert.notEqual(readMembership(file)[TA(700)], readMembership(file)[LA('b-actor')]);
// The ambiguous state is validated BEFORE any later owner rejection: the correction alone leaves no Person spanning two humans and the stored claims equal the derived ones (the b-actor native key is still on two Persons until its join, which is the next ready unit).
const ambiguous = await R.validateReconciliation(readInput(file), readMembership(file), {storedClaims: storedClaims(file)});
for (const name of ['no_person_spans_two_humans', 'claims_parity', 'every_record_has_one_person']) assert.equal(ambiguous.checks.find(check => check.name === name).ok, true, name + ' ' + JSON.stringify(ambiguous.checks.find(check => check.name === name).detail));
// The owner rejects the two wrong rows; the union of b-actor and 700 is supported again and the next delta joins the Persons from their current state (not redone).
await Members.rejectKeyRow(envOf(file), {scheme: 'tmdb_person', value: '500', recordId: TA(721), source: 'owner', observedAt: AT, expectedRevisions: {[TA(721)]: rev(file, TA(721))}, at: AT});
await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: 'nm0000999', recordId: TA(720), source: 'owner', observedAt: AT, expectedRevisions: {[TA(720)]: rev(file, TA(720))}, at: AT});
const stage2 = await R.planDelta(delta, readInput(file), {membership: readMembership(file), changedRecordIds: changed});
assert.deepEqual(stage2.units.map(unit => [unit.kind, unit.status]), [['merge', 'ready']], 'after the rejection the join is executable');
assert.deepEqual(plain(stage2.units[0].recordIds), [LA('b-actor'), LD('b-actor'), TA(700)].sort());
assert.equal(stage2.units[0].personIds.length, 3, 'three Persons: nothing is redone, every holder is listed');
await applyUnit(file, stage2.units[0]);
const after2 = await R.validateReconciliation(readInput(file), readMembership(file), {storedClaims: storedClaims(file)});
assert.deepEqual(after2.checks.filter(check => !check.ok), [], JSON.stringify(after2.checks.filter(check => !check.ok)));
assert.equal((await R.planReconciliation(readInput(file), {membership: readMembership(file)})).totals.ready, 0, 'the delta is empty after its passes: the loop terminates');
assert.equal(R.deriveClaims(readInput(file), readMembership(file)).competing.length, 0);

// CORRECTION: the bridge that justified a merge is rejected afterwards; the Person now holds two humans, and the plan says so with a native-closed split that the writer executes.
await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: 'nm0000810', recordId: LA('w-actor'), source: 'owner', observedAt: AT, expectedRevisions: {[membership2[LA('w-actor')] === membership2[TA(810)] ? membership2[LA('w-actor')] : LA('w-actor')]: rev(file, readMembership(file)[LA('w-actor')])}, at: AT});
const broken = await R.planReconciliation(readInput(file), {membership: readMembership(file)});
const fix = broken.units.find(unit => unit.kind === 'split');
assert.ok(fix, 'a Person that spans two humans after a rejection is a split unit');
assert.ok((await R.validateReconciliation(readInput(file), readMembership(file), {storedClaims: storedClaims(file)})).checks.find(check => check.name === 'no_person_spans_two_humans').ok === false);
await applyUnit(file, fix);
const fixed = await R.validateReconciliation(readInput(file), readMembership(file), {storedClaims: storedClaims(file)});
assert.equal(fixed.ok, true, JSON.stringify(fixed.checks.filter(check => !check.ok)));
assert.notEqual(readMembership(file)[LA('w-actor')], readMembership(file)[TA(810)]);
assert.equal(counts(file).records, counts0.records + 3, 'still lossless after delta and correction: only the three new records were added');
assert.equal(counts(file).aliases, counts0.aliases + 3);
assert.equal(Object.values(violations(file)).reduce((sum, n) => sum + n, 0), 0);

// ---- 9b. P1 #1: the planner's `ready` is the writer's accept; a cap is a continuation the writer also refuses ----
{
  const world2 = ids => {
    const f = copyOf(chain);
    exec(f, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
    return f;
  };
  // The ensemble: one human of two records whose key is also held (untrusted rows) by N other records. The writer reads those holders in bulk (one bound JSON list each, `json_each`) and fences the exact
  // tuples and every holder revision; there is no count cap, only the size of a bound list. It commits at 25 and 60 holders (the delivered 24/12 caps refused 25), with read and statement counts that do not
  // grow with the holders.
  const costs = [];
  for (const N of [25, 60]) {
    const crowd = Array.from({length: N}, (_, i) => RL('crowd-' + N + '-' + String(i).padStart(2, '0')));
    const ids = [TA(2000), LA('ens'), ...crowd, RL('late')];
    const f = world2(ids);
    await addRecord(f, TA(2000), {rows: [{scheme: 'wikidata', value: 'Q2000'}]});
    await addRecord(f, LA('ens'), {rows: [{scheme: 'wikidata', value: 'Q2000', obtained: 'bridge'}]});
    for (const id of crowd) await addRecord(f, id, {rows: [{scheme: 'wikidata', value: 'Q2000', trusted: false}]});
    const input = readInput(f), membership = readMembership(f);
    const plan = await R.planReconciliation(input, {membership});
    const unit = plan.units.find(item => item.recordIds.includes(TA(2000)) && item.recordIds.includes(LA('ens')));
    assert.ok(unit, 'the human is a unit');
    assert.equal(unit.status, 'ready', JSON.stringify(unit.exceeds));
    const command = (file, mergeId, hooks = {}) => {
      const env = {DB: d1Standin(file, {maxBinds: 100, ...hooks})};
      return {env, run: () => Members.mergePersons(env, R.mergeInput({...unit, mergeId}, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(file, id)])), at: AT}))};
    };
    // RACE 1: a record that arrives with the key between the holder read and the commit fails the exact holder fence; nothing is merged.
    const raced = copyOf(f);
    let arrived = false;
    const arrival = command(raced, 'race-arrival', {onBatch: async statements => { if (arrived || !statements.some(item => /INSERT INTO person_merge /.test(item.text))) return; arrived = true; await addRecord(raced, RL('late'), {rows: [{scheme: 'wikidata', value: 'Q2000', trusted: false}]}); }});
    const arrivalError = await code(arrival.run());
    assert.ok(arrived && arrivalError, 'an arriving holder is refused: ' + arrivalError);
    assert.equal(Number(sql(raced, "SELECT COUNT(*) n FROM person_merge")[0].n), 0, 'nothing merged');
    // RACE 2: a revision bump of a holding Person (an owner rejection of a crowd row) between the read and the commit.
    const bumped = copyOf(f);
    let moved = false;
    const bump = command(bumped, 'race-revision', {onBatch: async statements => { if (moved || !statements.some(item => /INSERT INTO person_merge /.test(item.text))) return; moved = true; await Members.rejectKeyRow(envOf(bumped), {scheme: 'wikidata', value: 'Q2000', recordId: crowd[0], source: 'owner', observedAt: AT, expectedRevisions: {[crowd[0]]: rev(bumped, crowd[0])}, at: AT}); }});
    const bumpError = await code(bump.run());
    assert.ok(moved && bumpError, 'a moved holder revision is refused: ' + bumpError);
    assert.equal(Number(sql(bumped, "SELECT COUNT(*) n FROM person_merge")[0].n), 0, 'nothing merged');
    // COMMIT, then restart: the same command is the writer's proven no-op.
    const real = command(f, 'ensemble-' + N);
    const done = await real.run();
    assert.equal(done.already, false, 'the writer commits what the planner called ready');
    costs.push({holders: N, queries: real.env.DB.calls.queries, batches: real.env.DB.calls.batches, statements: real.env.DB.calls.statements});
    const replay = await Members.mergePersons(envOf(f), {mergeId: 'ensemble-' + N, personIds: unit.personIds, expectedRevisions: {}, basis: unit.basis, at: '2027-01-01T00:00:00.000Z'});
    assert.equal(replay.already, true);
    const after = await R.validateReconciliation(readInput(f), readMembership(f), {storedClaims: storedClaims(f)});
    assert.equal(after.checks.find(check => check.name === 'claims_parity').ok, true);
  }
  assert.deepEqual({q: costs[0].queries, b: costs[0].batches, s: costs[0].statements}, {q: costs[1].queries, b: costs[1].batches, s: costs[1].statements}, 'bounded cost: the reads and statements do not grow with the number of other holders');
  // The size bound is the only limit left: a neighbourhood whose bound list would exceed NEIGHBOR_PARAM_BYTES_CAP is `continuation_required` in the plan (pure shape, about nine thousand holders).
  const wide = Array.from({length: 9000}, (_, i) => RL('wide-' + String(i).padStart(5, '0')));
  const huge = world([TA(9000), LA('wide-human'), ...wide], [ev(TA(9000), 'wikidata', 'Q9000', {obtained: 'external_ids'}), bridge(LA('wide-human'), 'wikidata', 'Q9000'), ...wide.map(id => ev(id, 'wikidata', 'Q9000', {trusted: false, obtained: 'bridge'}))]);
  const hugePlan = await R.planReconciliation(huge);
  const hugeUnit = hugePlan.units.find(item => item.recordIds.includes(TA(9000)));
  assert.equal(hugeUnit.status, 'continuation_required');
  assert.ok(hugeUnit.exceeds.some(item => item.bound === 'paramBytes' && item.cap === R.WRITER_BOUNDS.paramBytes), JSON.stringify(hugeUnit.exceeds));
  assert.equal(hugePlan.complete, false);
}
{
  // A mixed native + co_credit human: the planner picks the basis the writer can prove (only co_credit loads credits) and the real writer commits it.
  const ids = [LA('mix'), TA(3000), TD(3000), LA('mix-other')];
  const f = copyOf(chain);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  NAMES[LA('mix')] = 'Mixed Name'; NAMES[TA(3000)] = 'Mixed Name';
  await addRecord(f, LA('mix'), {credits: [{filmId: 'film:tmdb:1', role: 'actor'}]});
  await addRecord(f, TA(3000), {credits: [{filmId: 'film:tmdb:1', role: 'actor'}]});
  await addRecord(f, TD(3000), {credits: [{filmId: 'film:tmdb:1', role: 'director'}]});
  const plan = await R.planReconciliation(readInput(f), {membership: readMembership(f)});
  const unit = plan.units.find(item => item.recordIds.includes(LA('mix')));
  assert.ok(unit && unit.status === 'ready', JSON.stringify(plan.units.map(item => [item.recordIds, item.status, item.attempts])));
  assert.equal(unit.basis, 'co_credit');
  assert.equal((await applyUnit(f, unit)).already, false, 'the writer commits what the planner called ready');
}
{
  // A prolific person on co_credit only: two records with different native ids, no shared key, credited on 100 verified Films by three sources each (600 raw rows, above the delivered 400-row cap). The writer
  // reads DISTINCT slots in bulk and commits; the plan says ready.
  const A = LA('prolific'), B = TA(6000);
  const f = copyOf(chain);
  const films = Array.from({length: 100}, (_, i) => 'film:tmdb:' + (7000 + i));
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ${films.map((id, i) => `('${id}',1,'tmdb:${7000 + i}','${AT}')`).join(',')};
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${[A, B].map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  NAMES[A] = 'Prolific Name'; NAMES[B] = 'Prolific Name';
  const many3 = films.flatMap(filmId => ['x', 'y', 'z'].map((source, k) => ({filmId, role: 'actor', source, ordinal: k})));
  for (const id of [A, B]) for (let i = 0; i < many3.length; i += 30) await addRecord(f, id, {credits: many3.slice(i, i + 30)});
  assert.equal(Number(sql(f, 'SELECT COUNT(*) n FROM film_person_credit_record')[0].n), 600);
  const plan = await R.planReconciliation(readInput(f), {membership: readMembership(f)});
  const unit = plan.units.find(item => item.recordIds.includes(A));
  assert.ok(unit && unit.status === 'ready' && unit.basis === 'co_credit', JSON.stringify(unit));
  assert.equal((await applyUnit(f, unit)).already, false, 'the writer commits a person with 600 raw credit rows');
}
{
  // A split of three parts through the real writer: one command, one revision bump, every part becomes its own Person; a restart is a proven no-op and a stale revision is refused.
  const ids = [RL('s0'), RL('s1'), RL('s2'), RL('s3')];
  const f = copyOf(chain);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  // Four keyless records joined by one corroborated bridge key through the real merge writer, then the owner rejects three of the rows: the Person holds four humans.
  for (const id of ids) await addRecord(f, id, {rows: [{scheme: 'wikidata', value: 'Q4000'}]});
  const join = (await R.planReconciliation(readInput(f), {membership: readMembership(f)})).units.find(unit => unit.kind === 'merge');
  assert.ok(join && join.status === 'ready', JSON.stringify(join));
  await applyUnit(f, join);
  for (const id of ids.filter(id => readMembership(f)[id] !== id || true).slice(1)) await Members.rejectKeyRow(envOf(f), {scheme: 'wikidata', value: 'Q4000', recordId: id, source: 'owner', observedAt: AT, expectedRevisions: {[readMembership(f)[id]]: rev(f, readMembership(f)[id])}, at: AT});
  const input = readInput(f), membership = readMembership(f);
  const plan = await R.planReconciliation(input, {membership});
  const split = plan.units.find(unit => unit.kind === 'split');
  assert.ok(split && split.status === 'ready', JSON.stringify(plan.units));
  assert.equal(split.parts.length, 4);
  assert.equal(split.separate.length, 3);
  assert.equal(split.remainingAfter, 0);
  const stale = await code(Members.splitPerson(envOf(f), R.splitInput(split, {revision: rev(f, split.personId) + 7, at: AT})));
  assert.ok(stale, 'a stale revision is refused: ' + stale);
  const revisionBefore = rev(f, split.personId);
  assert.equal((await applyUnit(f, split)).already, false);
  assert.equal(rev(f, split.personId), revisionBefore + 1, 'one command, one revision bump');
  const replay = await Members.splitPerson(envOf(f), R.splitInput(split, {revision: revisionBefore, at: '2027-01-01T00:00:00.000Z'}));
  assert.equal(replay.already, true, 'a restart of the same command is a proven no-op');
  const m2 = readMembership(f);
  assert.equal(new Set(ids.map(id => m2[id])).size, 4, 'four parts, four Persons');
  const v = await R.validateReconciliation(readInput(f), m2, {storedClaims: storedClaims(f)});
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(check => !check.ok)));
}

// ---- 9b'. P1.2: a split command is judged by the groups the WRITER would produce; an owner-joined association is never undone ----
{
  // pure: one Person holds A, L and K; the owner joined L+K; no bridge rows. The writer (no owner decisions) would split [L,K] into two groups, so the planner keeps [L,K] and separates A.
  const A = TA(5000), L = LA('ow-l'), K = RL('ow-k');
  const input = world([A, L, K], [], {decisions: [{personIds: [L, K], verdict: 'same', at: AT, basis: 'owner_review'}]});
  const membership = {[A]: A, [L]: A, [K]: A};
  const plan = await R.planReconciliation(input, {membership});
  const split = plan.units.find(unit => unit.kind === 'split');
  assert.ok(split && split.status === 'ready', JSON.stringify(plan.units));
  assert.deepEqual(plain(split.separate), [A], 'the owner-joined part stays together; the other part leaves');
  assert.deepEqual(plain(split.keepRecordIds), [K, L].sort());
  // no exact command exists: owner joins L+K and M+N inside one Person with A: any single command would undo one of them
  const [M, N] = [TA(5001), RL('ow-n')];
  const stuck = await R.planReconciliation(world([A, L, K, M, N], [], {decisions: [{personIds: [L, K], verdict: 'same', at: AT, basis: 'owner_review'}, {personIds: [M, N], verdict: 'same', at: AT, basis: 'owner_review'}]}), {membership: {[A]: A, [L]: A, [K]: A, [M]: A, [N]: A}});
  const hard = stuck.units.find(unit => unit.kind === 'split');
  assert.notEqual(hard.status, 'ready', 'a command that would undo a valid owner decision is never ready');
  assert.equal(hard.status, 'pending_owner_same');
  assert.equal(hard.reason, 'writer_partition_differs');
  assert.deepEqual(R.nextBatch(stuck), []);
  assert.equal(stuck.complete, false);
  // real writer: the planned command commits; L and K stay one association
  const f = copyOf(chain);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${[A, L, K].map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  for (const id of [A, L, K]) await addRecord(f, id, {rows: [{scheme: 'wikidata', value: 'Q5000', obtained: 'bridge'}]});
  const join = (await R.planReconciliation(readInput(f), {membership: readMembership(f)})).units.find(unit => unit.kind === 'merge');
  await applyUnit(f, join);
  for (const id of [L, K]) await Members.rejectKeyRow(envOf(f), {scheme: 'wikidata', value: 'Q5000', recordId: id, source: 'owner', observedAt: AT, expectedRevisions: {[readMembership(f)[id]]: rev(f, readMembership(f)[id])}, at: AT});
  const live = {...readInput(f), decisions: [{personIds: [L, K], verdict: 'same', at: AT, basis: 'owner_review'}]};
  const real = await R.planReconciliation(live, {membership: readMembership(f)});
  const command = real.units.find(unit => unit.kind === 'split');
  assert.ok(command && command.status === 'ready', JSON.stringify(real.units));
  assert.equal((await applyUnit(f, command)).already, false, 'the writer commits the exact command');
  const after = readMembership(f);
  assert.equal(after[L], after[K], 'the owner association L+K survives the correction');
  assert.notEqual(after[A], after[L]);
}

// ---- 9d. P1.1: a Person of more than 96 records (the retired record cap) merges and splits through the REAL writers; statements stay constant in the number of records ----
// Run on both schemas: PERSON_STATEMENT_CAP bounds the writer's own statements; with the index tables the unit fences and replaces ride outside it (AIR-982 S2) and are not counted.
for (const base of [migrated(91), chain]) {
  const ids = Array.from({length: 130}, (_, index) => RL('many-' + String(index).padStart(3, '0')));
  const f = copyOf(base);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  for (const [index, id] of ids.entries()) { try { await addRecord(f, id, {rows: [{scheme: 'wikidata', value: 'Q9130'}]}); } catch (error) { throw new Error('seed ' + index + ' ' + error.code); } }
  const statementCounts = [];
  const d1 = file => ({DB: d1Standin(file, {onBatch: batch => statementCounts.push(batch.filter(item => !isIndexStatement(item.text)).length)})});
  const applyCounted = (unit, revisions) => (unit.kind === 'merge'
    ? Members.mergePersons(d1(f), R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(f, id)])), at: AT}))
    : Members.splitPerson(d1(f), R.splitInput(unit, {revision: rev(f, unit.personId), at: AT})));
  let rounds = 0;
  for (;;) {
    const plan = await R.planReconciliation(readInput(f), {membership: readMembership(f)});
    const unit = plan.units.find(item => item.kind === 'merge' && item.status === 'ready');
    if (!unit) break;
    await applyCounted(unit);
    assert.ok(++rounds < 40);
  }
  assert.ok(rounds >= Math.ceil(129 / (Members.MERGE_PERSON_CAP - 1)), 'chained steps of at most the batch bound: ' + rounds);
  assert.ok(Math.max(...statementCounts) >= 50, 'the steps really fill the batch');
  const joined = readMembership(f);
  const holder = joined[ids[0]];
  assert.equal(new Set(ids.map(id => joined[id])).size, 1, 'all 130 records are one Person');
  assert.equal(sql(f, `SELECT COUNT(*) n FROM person_record WHERE person_id='${holder}'`)[0].n >= ids.length, true);
  for (const id of ids.slice(1)) await Members.rejectKeyRow(envOf(f), {scheme: 'wikidata', value: 'Q9130', recordId: id, source: 'owner', observedAt: AT, expectedRevisions: {[readMembership(f)[id]]: rev(f, readMembership(f)[id])}, at: AT});
  let splits = 0;
  for (;;) {
    const plan = await R.planReconciliation(readInput(f), {membership: readMembership(f)});
    const unit = plan.units.find(item => item.kind === 'split' && item.status === 'ready');
    if (!unit) break;
    await applyCounted(unit);
    assert.ok(++splits < 60);
  }
  const done = readMembership(f);
  assert.equal(new Set(ids.map(id => done[id])).size, 130, 'every record is its own human again');
  assert.ok(Math.max(...statementCounts) <= Store.PERSON_STATEMENT_CAP, 'one batch per command, within the statement cap, whatever the record count: ' + Math.max(...statementCounts));
  const v = await R.validateReconciliation(readInput(f), done, {storedClaims: storedClaims(f)});
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(check => !check.ok)));
}

{
  // A chained step must be connected by the human's own links and inside ONE human: two unrelated Persons are refused even with `chained`.
  const ids = [RL('un-a'), RL('un-b')];
  const f = copyOf(chain);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  for (const id of ids) await addRecord(f, id);
  const refusal = await code(Members.mergePersons(envOf(f), {mergeId: 'chained-unrelated', personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(f, id)])), basis: 'external_bridge', chained: true, at: AT}));
  assert.equal(refusal, 'person_merge_unproven');
}

// ---- 9e. P1.1 (review): a split part of more than 100 records needs no per-record bind (D1: 100 bound parameters per statement) ----
{
  const orig = RL('aa-orig');
  const ids = [orig, ...Array.from({length: 101}, (_, index) => RL('big-' + String(index).padStart(3, '0')))];
  const f = copyOf(chain);
  exec(f, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  for (const id of ids) await addRecord(f, id, {rows: [{scheme: 'wikidata', value: 'Q7101'}]});
  const strict = {DB: d1Standin(f, {maxBinds: 100})};
  const step = unit => (unit.kind === 'merge'
    ? Members.mergePersons(strict, R.mergeInput(unit, {revisions: Object.fromEntries(unit.personIds.map(id => [id, rev(f, id)])), at: AT}))
    : Members.splitPerson(strict, R.splitInput(unit, {revision: rev(f, unit.personId), at: AT})));
  for (let round = 0; ; round++) {
    const unit = (await R.planReconciliation(readInput(f), {membership: readMembership(f)})).units.find(item => item.kind === 'merge' && item.status === 'ready');
    if (!unit) break;
    await step(unit);
    assert.ok(round < 40);
  }
  assert.equal(new Set(ids.map(id => readMembership(f)[id])).size, 1);
  // The erroneous bridge of the ORIGINAL record is rejected: one part keeps the original, the other part holds 101 records that stay one human through the still valid key.
  await Members.rejectKeyRow(strict, {scheme: 'wikidata', value: 'Q7101', recordId: orig, source: 'owner', observedAt: AT, expectedRevisions: {[readMembership(f)[orig]]: rev(f, readMembership(f)[orig])}, at: AT});
  const plan = await R.planReconciliation(readInput(f), {membership: readMembership(f)});
  const split = plan.units.find(item => item.kind === 'split');
  assert.ok(split && split.status === 'ready', JSON.stringify(split));
  const separated = split.separate.length;
  assert.ok(separated >= 101 || split.parts.some(part => part.length >= 101), 'a part of more than 100 records is moved by one command');
  const before = readFacts(f);
  const done = await step(split);
  assert.equal(done.already, false);
  const replay = await Members.splitPerson(strict, R.splitInput(split, {revision: rev(f, split.personId) - 1, at: '2027-01-01T00:00:00.000Z'}));
  assert.equal(replay.already, true, 'restart is a proven no-op');
  const m = readMembership(f);
  assert.notEqual(m[orig], m[ids[1]]);
  assert.equal(new Set(ids.slice(1).map(id => m[id])).size, 1, 'the 101 records stay one human');
  const v = await R.validateReconciliation(readInput(f), m, {storedClaims: storedClaims(f), facts: {before, after: readFacts(f)}});
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(check => !check.ok)));
}

// ---- 9c. cursor, stale plan, claims parity, compareFacts (pure) ----
{
  const ids = [TA(1), TD(1), TA(2), TD(2), TA(3), TD(3)];
  const input = world(ids, []);
  const plan = await R.planReconciliation(input, {batchUnits: 1});
  const first = R.nextBatch(plan);
  assert.equal(first.length, 1);
  const cursor = R.cursorOf(plan, first[0]);
  assert.equal(R.nextBatch(plan, cursor).length, 1);
  assert.notDeepEqual(R.nextBatch(plan, cursor)[0].unitId, first[0].unitId);
  // A cursor of another snapshot or membership is never trusted: the pass restarts at the first ready unit.
  assert.deepEqual(R.nextBatch(plan, {...cursor, snapshot: 'x'}).map(unit => unit.unitId), first.map(unit => unit.unitId));
  assert.deepEqual(R.nextBatch(plan, {...cursor, membership: 'x'}).map(unit => unit.unitId), first.map(unit => unit.unitId));
  assert.deepEqual(R.nextBatch(plan, 'person:foo').map(unit => unit.unitId), first.map(unit => unit.unitId), 'a bare position is not a cursor');
  // A plan supplied to the validation is checked, never trusted.
  const membership = {[TA(1)]: TA(1), [TD(1)]: TA(1), [TA(2)]: TA(2), [TD(2)]: TA(2), [TA(3)]: TA(3), [TD(3)]: TA(3)};
  const claims = {'tmdb_person:1': TA(1), 'tmdb_person:2': TA(2), 'tmdb_person:3': TA(3)};
  const stalePlan = await R.planReconciliation(input, {});
  const ok = await R.validateReconciliation(input, membership, {storedClaims: claims, plan: await R.planReconciliation(input, {membership})});
  assert.equal(ok.ok, true, JSON.stringify(ok.checks.filter(check => !check.ok)));
  const bad = await R.validateReconciliation(input, membership, {storedClaims: claims, plan: stalePlan});
  assert.equal(bad.checks.find(check => check.name === 'plan_is_current').ok, false);
  assert.equal(bad.ok, false);
  const wrongOwner = await R.validateReconciliation(input, membership, {storedClaims: {...claims, 'tmdb_person:1': TA(2)}});
  assert.equal(wrongOwner.checks.find(check => check.name === 'claims_parity').ok, false);
  const none = await R.validateReconciliation(input, membership);
  assert.equal(none.checks.find(check => check.name === 'claims_parity').ok, false, 'no stored claims supplied: the parity is not proven');
  // compareFacts: arrivals are reported not counted against the proof; a loss and an alteration fail; a rejection is the one permitted change.
  const row = {record_id: 'r', scheme: 'imdb_nm', value: 'nm1', trusted: 1, conflicting: 0, provenance_json: '[]'};
  const base = {records: [], externalIds: [row], aliases: [], credits: []};
  assert.equal(R.compareFacts(base, {...base, aliases: [{record_id: 'r', kind: 'name', value: 'n', source: 's'}]}).ok, true);
  assert.equal(R.compareFacts(base, {...base, aliases: [{record_id: 'r', kind: 'name', value: 'n', source: 's'}]}).added.length, 1);
  assert.equal(R.compareFacts(base, {...base, externalIds: []}).ok, false);
  assert.equal(R.compareFacts(base, {...base, externalIds: [{...row, value: 'nm1', trusted: 1, conflicting: 0, provenance_json: '[]', extra: 1}]}).ok, false);
  const rejected = R.compareFacts(base, {...base, externalIds: [{...row, trusted: 0, conflicting: 1, provenance_json: '[{"e":1}]'}]});
  assert.equal(rejected.ok, true);
  assert.equal(rejected.rejected.length, 1);
}

// ---- 10. dormancy and bound drift ----
{
  // The plan classifies a unit by the caps of the writer; a changed cap of the writer must change them here (the writer file is the authority).
  const writer = fs.readFileSync('src/canonical-person-membership.js', 'utf8');
  assert.equal(/CREDIT_ROWS_CAP|KEY_ROWS_CAP|NEIGHBOR_RECORDS_CAP|NEIGHBOR_PERSONS_CAP|PAIR_ROWS_CAP/.test(writer), false, 'no count caps remain on evidence reads: the size of a bound list is the limit');
  assert.equal(R.WRITER_BOUNDS.persons, Members.MERGE_PERSON_CAP);
  assert.equal(R.WRITER_BOUNDS.splitGroups, Members.SPLIT_GROUP_CAP);
  assert.equal(R.WRITER_BOUNDS.paramBytes, Members.NEIGHBOR_PARAM_BYTES_CAP, 'the size bound of the bound holder lists');
  // Offline only: no Worker module, no bundle entry and no route imports the plan (it never runs in production; O2 is a separate, owner-approved operation).
  const bundle = fs.readFileSync('build.mjs', 'utf8');
  const worker = fs.readdirSync('src').filter(name => name.endsWith('.js')).map(name => fs.readFileSync('src/' + name, 'utf8')).join('\n');
  assert.equal(bundle.includes('canonical-person-reconciliation'), false);
  assert.equal(worker.includes('canonical-person-reconciliation'), false);
  const domain = fs.readFileSync('src/domain/canonical-person-reconciliation.js', 'utf8');
  assert.equal(/\b(fetch|env\.|Date\.now|new Date|Math\.random|process\.)/.test(domain.replace(/^\s*\/\/.*$/gm, '')), false, 'pure: no I/O, clock, randomness or environment');
}

console.log('canonical-person-reconciliation: ok');
