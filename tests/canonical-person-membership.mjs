import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-753 / AIR-778 (ADR 0236 card S2, ADR 0242 card S2b): the native-first resolver, the reversible merge and split writers and the per-row rejection of a bridge assertion.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, a model or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {canonicalPersons} from '../src/domain/canonical-person.js';
import {chooseSurvivor, planFactScopes, planMerge, planSplit, mintSplitPersonId} from '../src/domain/canonical-person-membership.js';
import * as Store from '../src/canonical-person-store.js';
import * as Keys from '../src/canonical-person-key.js';
import * as Members from '../src/canonical-person-membership.js';

const AT = '2026-12-05T10:00:00.000Z';
const plain = value => JSON.parse(JSON.stringify(value));
const P = (id, extra = {}) => ({id, original: 'Clint Eastwood', aliases: [], localization: null, ...extra});
const ev = (recordId, scheme, value, extra = {}) => ({recordId, scheme, value, trusted: true, obtained: 'credit', ...extra});
const LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood', TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190';

// ---- 1. the extended resolver (pure) ----
{
  const four = [LA, LD, TA, TD].map(id => P(id));
  // Derived-only behaviour is unchanged: two keys, two humans, until something joins them.
  const plainModel = canonicalPersons({persons: four});
  assert.equal(plainModel.humans.length, 2);
  // Clint Eastwood, four records, one human, by a verified bridge: the Letterboxd record and the TMDB record carry the same Wikidata item.
  const bridged = canonicalPersons({persons: four, externalIds: [ev(LA, 'wikidata', 'Q43203', {obtained: 'bridge'}), ev(TA, 'wikidata', 'Q43203', {obtained: 'external_ids'})]});
  assert.equal(bridged.humans.length, 1);
  assert.deepEqual(plain(bridged.humans[0].memberIds), [LA, LD, TA, TD].sort());
  assert.deepEqual(bridged.humans[0].links.map(link => link.basis).sort(), ['external_bridge', 'same_key', 'same_key']);
  assert.equal(bridged.totals.links.external_bridge, 1);
  // The same IMDb key of two trusted credits is a same_key link of its own scheme.
  const imdb = canonicalPersons({persons: four, externalIds: [ev(LA, 'imdb_nm', 'nm0000142'), ev(TA, 'imdb_nm', 'nm0000142')]});
  assert.equal(imdb.humans.length, 1);
  assert.ok(imdb.humans[0].links.some(link => link.basis === 'same_key' && link.key === 'imdb_nm:nm0000142'));
  // Input order never matters.
  const reversed = canonicalPersons({persons: [...four].reverse(), externalIds: [ev(TA, 'wikidata', 'Q43203', {obtained: 'external_ids'}), ev(LA, 'wikidata', 'Q43203', {obtained: 'bridge'})]});
  assert.deepEqual(plain(reversed), plain(bridged));
  // A name, a transliteration or an AI-localized value is never evidence: four records with one name and no key evidence stay two humans, the namesake is a candidate.
  const named = canonicalPersons({persons: four.map(person => ({...person, localization: {status: 'provisional', value: 'Клинт Иствуд', source: 'ai'}})), externalIds: []});
  assert.equal(named.humans.length, 2);
  assert.ok(named.candidates.some(item => item.reason === 'name_only'));
  // Competing values of one scheme block the join and stay a candidate: Q1 on one human and Q2 on the other, both claiming the same IMDb key.
  const clash = canonicalPersons({persons: [P(LA), P(TA)], externalIds: [ev(LA, 'wikidata', 'Q1'), ev(TA, 'wikidata', 'Q2'), ev(LA, 'imdb_nm', 'nm0000142'), ev(TA, 'imdb_nm', 'nm0000142')]});
  assert.equal(clash.humans.length, 2, 'two different Wikidata items cannot be one human');
  assert.ok(clash.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('imdb_nm:nm0000142')));
  // ADR 0242: native identity first. Actor and director records of one TMDB id are one human with no conflict state, and a caller flag cannot reject a native row.
  const nativePair = canonicalPersons({persons: [P(TA), P(TD)], externalIds: [ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190', {conflicting: true, trusted: false})]});
  assert.equal(nativePair.humans.length, 1, 'a native row is fixed: trusted and never rejected, whatever the flags say');
  assert.deepEqual(nativePair.candidates, []);
  // A compatible TMDB/Letterboxd bridge: a Letterboxd record (no native TMDB id) asserts the TMDB person of the native pair; the union is accepted.
  const lbBridge = canonicalPersons({persons: [P(LA), P(TA), P(TD)], externalIds: [ev(LA, 'tmdb_person', '190', {obtained: 'bridge'}), ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190')]});
  assert.equal(lbBridge.humans.length, 1);
  assert.deepEqual(lbBridge.humans[0].links.map(link => link.basis).sort(), ['external_bridge', 'same_key']);
  // Review P1 #2: a wrong raw assertion on a native record never poisons an independent compatible union. Native 191 asserts the wrong 190; a Letterboxd record b independently asserts 191: they still join, in every order.
  {
    const N1 = 'person:tmdb_actor/191', N2 = 'person:tmdb_director/191', LB = 'person:actor/b';
    const rows = [ev(N1, 'tmdb_person', '190', {obtained: 'bridge'}), ev(LB, 'tmdb_person', '191', {obtained: 'bridge'})];
    const run = (people, evidence) => canonicalPersons({persons: people.map(id => P(id)), externalIds: evidence});
    const base = run([TA, TD, N1, N2, LB], rows);
    assert.equal(base.humanOf[N1], base.humanOf[LB], 'the compatible LB bridge to 191 joins the native 191 group');
    assert.equal(base.humanOf[N1], base.humanOf[N2]);
    assert.notEqual(base.humanOf[N1], base.humanOf[TA], 'the wrong 190 assertion joins nothing');
    assert.ok(base.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:190')));
    for (const [people, evidence] of [[[LB, N2, N1, TD, TA], [...rows].reverse()], [[N1, LB, TA, N2, TD], rows]]) assert.deepEqual(plain(run(people, evidence)), plain(base), 'input order never matters');
    // a native actor/director pair whose bridge values disagree is one human and does not stop an independent compatible union
    const pair = run([TA, TD, LA], [ev(TA, 'wikidata', 'Q1', {obtained: 'external_ids'}), ev(TD, 'wikidata', 'Q2', {obtained: 'external_ids'}), ev(LA, 'tmdb_person', '190', {obtained: 'bridge'})]);
    assert.equal(pair.humans.length, 1);
  }
  // Review P1 #3: two competing plausible targets are never chosen between. Native TMDB 190 and two native Letterboxd slugs a and b both assert 190: nothing joins, in either input order and either lexical order.
  {
    const run = (slugs, order) => canonicalPersons({persons: [TA, TD, ...slugs.map(slug => 'person:actor/' + slug)].map(id => P(id)), externalIds: order(slugs.map(slug => ev('person:actor/' + slug, 'tmdb_person', '190', {obtained: 'bridge'})))});
    for (const slugs of [['a', 'b'], ['b', 'a'], ['zed', 'abe']]) for (const order of [rows => rows, rows => [...rows].reverse()]) {
      const model = run(slugs, order);
      assert.equal(model.humans.length, 3, 'the ambiguous association is refused, no slug is chosen');
      assert.equal(model.humanOf[TA], model.humanOf[TD], 'the native mapping is retained');
      assert.ok(model.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:190')));
    }
    // a mixed case: a wrong native (191) and a unique compatible Letterboxd slug: the unique one still joins
    const mixed = canonicalPersons({persons: [TA, TD, 'person:tmdb_actor/191', 'person:actor/a'].map(id => P(id)), externalIds: [ev('person:tmdb_actor/191', 'tmdb_person', '190', {obtained: 'bridge'}), ev('person:actor/a', 'tmdb_person', '190', {obtained: 'bridge'})]});
    assert.equal(mixed.humanOf[TA], mixed.humanOf['person:actor/a'], 'the unique compatible target joins');
    assert.notEqual(mixed.humanOf[TA], mixed.humanOf['person:tmdb_actor/191']);
  }
  // Third review: three or more competing targets of one native key are all refused, whatever their number, names or order (no parity or lexical survivor).
  {
    const run = slugs => canonicalPersons({persons: [TA, ...slugs.map(slug => 'person:actor/' + slug)].map(id => P(id)), externalIds: slugs.map(slug => ev('person:actor/' + slug, 'tmdb_person', '190', {obtained: 'bridge'}))});
    for (const slugs of [['a', 'b', 'c'], ['c', 'b', 'a'], ['m', 'z', 'a'], ['a', 'b', 'c', 'd'], ['d', 'c', 'b', 'a', 'e']]) {
      const model = run(slugs);
      assert.equal(model.humans.length, slugs.length + 1, 'every competing target stays alone: ' + slugs.join());
      assert.equal(model.candidates.filter(item => item.reason === 'conflicting_keys').length, slugs.length);
      for (const slug of slugs) assert.notEqual(model.humanOf['person:actor/' + slug], model.humanOf[TA]);
    }
    // overlapping conflicts: a and b compete for 190 while c is the only candidate of another native key and joins
    const overlap = canonicalPersons({persons: [TA, 'person:tmdb_actor/191', 'person:actor/a', 'person:actor/b', 'person:actor/c'].map(id => P(id)), externalIds: [ev('person:actor/a', 'tmdb_person', '190', {obtained: 'bridge'}), ev('person:actor/b', 'tmdb_person', '190', {obtained: 'bridge'}), ev('person:actor/c', 'tmdb_person', '191', {obtained: 'bridge'})]});
    assert.equal(overlap.humanOf['person:actor/c'], overlap.humanOf['person:tmdb_actor/191']);
    assert.notEqual(overlap.humanOf['person:actor/a'], overlap.humanOf[TA]);
    assert.notEqual(overlap.humanOf['person:actor/b'], overlap.humanOf[TA]);
  }
  // Second review, residual P1 #2/#3: the SAME compatibility and ambiguity rules over the whole candidate set, never a sort order.
  {
    const A = TA, B = 'person:tmdb_actor/191', L = 'person:actor/b', R = 'person:role/credit-x';
    const bridgeRows = (recordId, values) => values.map(value => ev(recordId, 'tmdb_person', value, {obtained: 'bridge'}));
    const run = (ids, externalIds, decisions = []) => canonicalPersons({persons: ids.map(id => P(id)), externalIds, decisions});
    // 1. competing targets across keys: L asserts both 190 (A) and 191 (B). No union is chosen, in either assignment and input order.
    for (const values of [['190', '191'], ['191', '190']]) for (const ids of [[A, B, L], [L, B, A]]) for (const flip of [false, true]) {
      const model = run(ids, flip ? [...bridgeRows(L, values)].reverse() : bridgeRows(L, values));
      assert.equal(model.humans.length, 3, 'the competing associations are refused, no key is lexically first');
      assert.notEqual(model.humanOf[A], model.humanOf[B]);
      assert.notEqual(model.humanOf[L], model.humanOf[A]);
      assert.notEqual(model.humanOf[L], model.humanOf[B]);
      assert.deepEqual(model.candidates.filter(item => item.reason === 'conflicting_keys').map(item => item.keys[0]).sort(), ['tmdb_person:190', 'tmdb_person:191']);
    }
    // rejecting one row disambiguates: the remaining valid link joins
    const disambiguated = run([A, B, L], [ev(L, 'tmdb_person', '190', {obtained: 'bridge'}), ev(L, 'tmdb_person', '191', {obtained: 'bridge', conflicting: true, trusted: false})]);
    assert.equal(disambiguated.humanOf[L], disambiguated.humanOf[A]);
    assert.notEqual(disambiguated.humanOf[L], disambiguated.humanOf[B]);
    // 2. an applicable owner `different` between two candidates: L and R never share a human, whatever the order
    const different = [{personIds: [L, R], verdict: 'different', at: '2026-12-05', basis: 'owner'}];
    for (const ids of [[A, L, R], [R, L, A]]) for (const flip of [false, true]) {
      const rows = [ev(L, 'tmdb_person', '190', {obtained: 'bridge'}), ev(R, 'tmdb_person', '190', {obtained: 'bridge'})];
      const model = run(ids, flip ? rows.reverse() : rows, different);
      assert.notEqual(model.humanOf[L], model.humanOf[R], 'the owner `different` is never violated');
      assert.equal(model.humans.length, 3, 'neither competing link is chosen by sort order');
      assert.ok(model.candidates.some(item => item.reason === 'owner_different' && item.keys?.includes('tmdb_person:190')));
    }
    // a unique candidate still joins next to the owner constraint
    const unique = run([A, L, R], [ev(R, 'tmdb_person', '190', {obtained: 'bridge'})], different);
    assert.equal(unique.humanOf[R], unique.humanOf[A]);
    assert.notEqual(unique.humanOf[L], unique.humanOf[R]);
    // 3. a wrong asserted native-scheme key with no native holder is no corroboration: B (native 191) and L both assert 190, there is no record of 190
    const absent = run([B, L], [ev(B, 'tmdb_person', '190', {obtained: 'bridge'}), ev(L, 'tmdb_person', '190', {obtained: 'bridge'})]);
    assert.equal(absent.humans.length, 2);
    assert.ok(absent.candidates.some(item => item.reason === 'conflicting_keys' && item.keys?.includes('tmdb_person:190')));
    // a legitimate bridge-only key still joins two native-less groups, and native-first acceptance of an independent correct 191 link is kept
    const bridgeOnly = run([LA, R], [ev(LA, 'imdb_nm', 'nm1', {obtained: 'bridge'}), ev(R, 'imdb_nm', 'nm1', {obtained: 'bridge'})]);
    assert.equal(bridgeOnly.humans.length, 1);
  }
  // Review P1 #1: a native link is same_key whatever its rows say
  assert.deepEqual(canonicalPersons({persons: [P(TA), P(TD)], externalIds: [ev(TA, 'tmdb_person', '190', {obtained: 'bridge'})]}).humans[0].links.map(link => link.basis), ['same_key']);
  // The erroneous bridge: B (native TMDB 191) asserts 190, which native records A own. A's identity is never in doubt: direct 190 resolves to A, B's assertion is a computed candidate, nothing is stored.
  const B1 = 'person:tmdb_actor/191', B2 = 'person:tmdb_director/191';
  const wrongBridge = externalIds => canonicalPersons({persons: [P(TA), P(TD), P(B1), P(B2)], externalIds});
  const wrong = wrongBridge([ev(B1, 'tmdb_person', '191'), ev(B2, 'tmdb_person', '191'), ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190'), ev(B1, 'tmdb_person', '190', {obtained: 'bridge'})]);
  assert.equal(wrong.humans.length, 2, 'the erroneous bridge joins nothing');
  assert.deepEqual(plain(wrong.humanOf[TA]), plain(wrong.humanOf[TD]));
  assert.equal(wrong.humanOf[TA], 'human:tmdb:190');
  const holder190 = wrong.humans.find(human => human.id === wrong.humanOf[TA]);
  assert.deepEqual(plain(holder190.memberIds), [TA, TD].sort(), 'the 190 lookup is not blocked');
  assert.deepEqual(plain(holder190.externalIds.find(item => item.scheme === 'tmdb_person' && item.value === '190').personIds), [TA, TD].sort());
  assert.deepEqual(plain(wrong.candidates.filter(item => item.reason === 'conflicting_keys').map(item => [item.keys, item.personIds])), [[['tmdb_person:190'], [B1, TA, TD].sort()]]);
  assert.ok(!('quarantine' in wrong.candidates[0]) && !('quarantinedKeys' in holder190));
  // Rejecting that one row (the existing `conflicting` column) only stops the report: same humans, no candidate.
  const rejected = wrongBridge([ev(B1, 'tmdb_person', '191'), ev(B2, 'tmdb_person', '191'), ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190'), ev(B1, 'tmdb_person', '190', {obtained: 'bridge', conflicting: true, trusted: false})]);
  assert.deepEqual(plain(rejected.humanOf), plain(wrong.humanOf));
  assert.deepEqual(rejected.candidates.filter(item => item.reason === 'conflicting_keys'), []);
  // The order of the rows never matters.
  assert.deepEqual(plain(wrongBridge([ev(B1, 'tmdb_person', '190', {obtained: 'bridge'}), ev(TD, 'tmdb_person', '190'), ev(B2, 'tmdb_person', '191'), ev(TA, 'tmdb_person', '190'), ev(B1, 'tmdb_person', '191')])), plain(wrong));
  // Each bridge row is judged against the native anchor on its own: the incompatible row of B does not veto a compatible row of a Letterboxd record on the same key.
  const both = canonicalPersons({persons: [P(LA), P(TA), P(TD), P(B1)], externalIds: [ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190'), ev(B1, 'tmdb_person', '191'), ev(B1, 'tmdb_person', '190', {obtained: 'bridge'}), ev(LA, 'tmdb_person', '190', {obtained: 'bridge'})]});
  assert.equal(both.humanOf[LA], both.humanOf[TA], 'the compatible assertion joins');
  assert.notEqual(both.humanOf[B1], both.humanOf[TA], 'the incompatible one does not');
  // Ambiguity is computed: one IMDb key claimed by records of two native TMDB ids joins none of them.
  const competing = canonicalPersons({persons: [P(TA), P(B1)], externalIds: [ev(TA, 'imdb_nm', 'nm0000142'), ev(B1, 'imdb_nm', 'nm0000142')]});
  assert.equal(competing.humans.length, 2);
  assert.deepEqual(plain(competing.candidates.filter(item => item.keys).map(item => [item.reason, item.keys])), [['conflicting_keys', ['imdb_nm:nm0000142']]]);
  // An owner `different` on records that share a native key is not an identity decision: the issue is informational and nothing changes (both modes).
  const decisions = [{personIds: [TA, TD], verdict: 'different', at: '2026-12-01T00:00:00.000Z', basis: 'owner'}];
  const informational = canonicalPersons({persons: [P(TA), P(TD)], externalIds: [], decisions});
  assert.equal(informational.humans.length, 1);
  assert.deepEqual(plain(informational.issues), [{code: 'owner_different_native_key', personIds: [TA, TD].sort(), key: 'tmdb_person:190'}]);
  assert.equal(canonicalPersons({persons: [P(TA), P(TD)], decisions}).issues[0].code, 'owner_different_native_key');
  // A legitimate owner `different` between records joined only by bridge evidence forbids that union (a computed candidate, not a quarantine).
  const apart = canonicalPersons({persons: [P(LA), P(TA)], externalIds: [ev(LA, 'imdb_nm', 'nm0000142'), ev(TA, 'imdb_nm', 'nm0000142')], decisions: [{personIds: [LA, TA], verdict: 'different', at: '2026-12-01T00:00:00.000Z', basis: 'owner'}]});
  assert.equal(apart.humans.length, 2);
  assert.deepEqual(plain(apart.candidates.filter(item => item.keys).map(item => [item.reason, item.keys])), [['owner_different', ['imdb_nm:nm0000142']]]);
  assert.deepEqual(apart.issues, []);
  // Ambiguity stays candidates: two Letterboxd namesakes and one TMDB record, no key evidence.
  const ambiguous = canonicalPersons({persons: [P('person:actor/a'), P('person:actor/b'), P('person:tmdb_actor/7')], externalIds: []});
  assert.equal(ambiguous.humans.length, 3);
  // Invalid evidence is reported, never guessed.
  assert.equal(canonicalPersons({persons: [P(LA)], externalIds: [{recordId: LA, scheme: 'nope', value: 'x', trusted: true}]}).issues[0].code, 'invalid_external_id');
}

// ---- 2. the pure planners ----
{
  assert.equal(chooseSurvivor([{id: 'person:h/b', keys: []}, {id: 'person:h/a', keys: [{scheme: 'letterboxd_person', value: 'x'}]}]), 'person:h/a', 'a Letterboxd key beats the smaller id');
  assert.equal(chooseSurvivor([{id: 'person:h/a', keys: [{scheme: 'letterboxd_person', value: 'x'}]}, {id: 'person:h/z', keys: [{scheme: 'tmdb_person', value: '1'}]}]), 'person:h/z', 'a TMDB key beats a Letterboxd key');
  assert.equal(chooseSurvivor([{id: 'person:h/b', keys: []}, {id: 'person:h/a', keys: []}]), 'person:h/a');
  assert.equal(planMerge({persons: [{id: 'a', recordIds: ['r']}]}).ok, false);
  assert.equal(planMerge({persons: Array.from({length: Members.MERGE_PERSON_CAP + 1}, (_, index) => ({id: 'p' + index, recordIds: ['r' + index]}))}).reason, 'bounded');
  const scopes = planFactScopes({facts: [
    {factId: 'f1', kind: 'owner_name', scope: ['r1']}, {factId: 'f2', kind: 'owner_name', scope: ['r1', 'r2']}, {factId: 'f3', kind: 'ai_localization', scope: ['r1', 'r3']}, {factId: 'f4', kind: 'owner_name', scope: ['r9']}, {factId: 'f5', kind: 'owner_name', scope: []},
  ], groups: [{personId: 'A', recordIds: ['r1', 'r2']}, {personId: 'B', recordIds: ['r3']}]});
  assert.deepEqual(scopes.transferred.map(item => [item.factId, item.personId]), [['f1', 'A'], ['f2', 'A']], 'a scope wholly inside one Person goes with it');
  assert.deepEqual(scopes.held.map(item => [item.factId, item.reason]), [['f3', 'scope_spans_persons']], 'a scope spanning both Persons is transferred to neither');
  assert.deepEqual(scopes.untouched, ['f4'], 'a fact entirely outside the change is untouched');
  assert.deepEqual(scopes.rearm, ['A', 'B']);
  assert.deepEqual(scopes.reviews.map(item => item.factId), [], 'f2 is wholly inside A; no owner review is needed');
  assert.deepEqual(scopes.issues.map(item => item.factId), ['f5']);
  const spanning = planFactScopes({facts: [{factId: 'o', kind: 'owner_name', scope: ['r1', 'r3']}, {factId: 'a', kind: 'ai_localization', scope: ['r1', 'r3']}], groups: [{personId: 'A', recordIds: ['r1']}, {personId: 'B', recordIds: ['r3']}]});
  assert.deepEqual(spanning.reviews.map(item => item.factId), ['o'], 'an owner fact asks for a re-application, an AI fact is simply re-derived');
  assert.deepEqual(spanning.rearm, ['A', 'B']);
  const split = planSplit({personId: 'P', recordIds: [LA, LD, TA, TD], separate: [TA, TD], persons: [LA, LD, TA, TD].map(id => P(id)), externalIds: [ev(LA, 'letterboxd_person', 'clint-eastwood'), ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190')]});
  assert.equal(split.ok, true);
  assert.deepEqual(plain(split.groups), [[TA, TD].sort()], 'two separated records that are still one human stay together');
  assert.deepEqual(plain(split.staying), [LA, LD].sort());
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA], separate: [LA, TA]}).reason, 'nothing_remains');
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA], separate: ['person:zzz']}).reason, 'separate_not_members');
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA, TD], separate: [TA]}).reason, 'native_key_not_closed', 'a native actor/director pair is never torn apart');
  assert.deepEqual(plain(planSplit({personId: 'P', recordIds: [LA, TA, TD], separate: [TA]}).issues.map(issue => [issue.code, issue.key])), [['native_key_not_closed', 'tmdb_person:190']]);
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA, TD], separate: [TA, TD]}).ok, true, 'the closed set leaves together even without stored rows');
  assert.deepEqual(plain(planSplit({personId: 'P', recordIds: [LA, TA, TD], separate: [TA, TD]}).groups), [[TA, TD].sort()]);
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA], separate: [TA], externalIds: [ev(LA, 'wikidata', 'Q1'), ev(TA, 'wikidata', 'Q1')]}).ok, true, 'a shared bridge key does not refuse the detach of a wrongly linked record');
  assert.equal(await mintSplitPersonId({splitId: 's', recordIds: [TA, LA]}), await mintSplitPersonId({splitId: 's', recordIds: [LA, TA]}));
  assert.notEqual(await mintSplitPersonId({splitId: 's', recordIds: [LA]}), await mintSplitPersonId({splitId: 't', recordIds: [LA]}));
}

// ---- 3. the writers on the real schema ----
const M = fs.readFileSync('migrations/0058_canonical_person.sql', 'utf8');
assert.ok(M.length > 0);
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-m' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const IDS = [LA, LD, TA, TD, 'person:tmdb_actor/191', 'person:tmdb_actor/192'];
// `enforce`: the O3-like flip of the one authority mode (ADR 0242). Claims are a derived shadow either way; only the second-owner refusal needs `canonical`.
const world = ({enforce = false} = {}) => {
  const file = copyOf(chain);
  exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,NULL,'${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  ${enforce ? "UPDATE canonical_person_authority SET mode='canonical',generation=1;" : ''}
  `);
  return file;
};
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const count = (file, table, where = '1=1') => sql(file, `SELECT COUNT(*) n FROM ${table} WHERE ${where}`)[0].n;
const write = (file, input) => Store.writeRecordEvidence(envOf(file), {at: AT, ...input});
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
// Each legacy record becomes its own Person at first (before O3 record_id = person_id), carrying its trusted key, a name and a credit.
const seed = async (file, ids = [LA, LD, TA, TD]) => {
  for (const id of ids) {
    const key = id.startsWith('person:tmdb') ? ev(id, 'tmdb_person', id.split('/')[1]) : ev(id, 'letterboxd_person', id.split('/')[1]);
    await write(file, {personId: id, expectedRevision: 0, records: [{recordId: id, source: source(id), externalIds: [{scheme: key.scheme, value: key.value, trusted: true, source: source(id), obtained: 'credit', observedAt: AT}], aliases: [{value: 'Clint Eastwood', source: source(id), type: 'credit', observedAt: AT}], credits: [{filmId: 'film:tmdb:1', role: id.includes('director') ? 'director' : 'actor', source: source(id), sourceOrdinal: 0, observedAt: AT}]}]});
  }
};
// ADR 0242: a BRIDGE row is a per-record assertion (here a shared IMDb id), the only kind of row that can be rejected. A native row (the key its own record id carries) is fixed.
const IMDB = 'nm0000142';
const bridgeRow = (recordId, extra = {}) => ({scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT, ...extra});
const addBridge = (file, personId, recordId = personId, extra = {}) => write(file, {personId, expectedRevision: rev(file, personId), records: [{recordId, source: source(recordId), externalIds: [bridgeRow(recordId, extra)]}]});
const revisions = (file, ids) => Object.fromEntries(ids.map(id => [id, rev(file, id)]));
const evidenceDump = file => JSON.stringify(sql(file, 'SELECT record_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json FROM person_record_external_id ORDER BY record_id,scheme,value'));
const aliasDump = file => JSON.stringify(sql(file, 'SELECT record_id,kind,value,source FROM person_record_alias ORDER BY record_id,kind,value,source'));
const creditDump = file => JSON.stringify(sql(file, 'SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record ORDER BY film_id,record_id,role,source,source_ordinal'));
const ownerSame = (a, b) => ({decisions: [{personIds: [a, b], verdict: 'same', at: AT, basis: 'owner_review'}], guards: [{sql: '1=1', params: []}]});
const code = promise => promise.then(() => null, error => error.code || error.message);
const members = (file, person) => sql(file, `SELECT record_id FROM person_record WHERE person_id='${person}' ORDER BY record_id`).map(row => row.record_id);
const merge = (file, ids, extra = {}) => Members.mergePersons(envOf(file), {mergeId: 'm:' + ids.join('+'), personIds: ids, expectedRevisions: revisions(file, ids), basis: 'same_key', evidence: {note: 'fixture'}, at: AT, ...extra});

// the writers refuse a database without the schema or off the marker (dormant: they need S1 and the open Film/Person marker)
await assert.rejects(() => Members.mergePersons({DB: d1Standin(copyOf(chain))}, {mergeId: 'x', personIds: [TA, TD], expectedRevisions: {[TA]: 0, [TD]: 0}, basis: 'same_key', at: AT}), error => /film_person|canonical_person|marker|authority/i.test(error.code || error.message));

// 3.1 a chain of merges: Clint Eastwood's four records become one Person, every row stays on its record, nothing is copied or lost
{
  const file = world();
  await seed(file);
  const before = {evidence: evidenceDump(file), aliases: aliasDump(file), credits: creditDump(file)};
  const m1 = await merge(file, [TA, TD]);
  assert.equal(m1.survivor, TA, 'a TMDB key wins, then the smaller id');
  assert.deepEqual(plain(m1.retired), [TD]);
  assert.deepEqual(members(file, TA), [TA, TD].sort());
  assert.deepEqual(sql(file, 'SELECT from_id,to_person_id FROM person_redirect'), [{from_id: TD, to_person_id: TA}]);
  assert.equal(rev(file, TA), 2);
  assert.equal(rev(file, TD), 2, 'a retired Person changes revision too');
  // The second pair, then the two humans by a verified co-credit.
  const m2 = await merge(file, [LA, LD], {mergeId: 'm:letterboxd', basis: 'same_key'});
  assert.equal(m2.survivor, LA);
  const m3 = await merge(file, [LA, TA], {mergeId: 'm:co-credit', basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['clint eastwood']}});
  assert.equal(m3.survivor, TA, 'the survivor of a merge of merged Persons is the one with the TMDB key');
  assert.deepEqual(members(file, TA), [LA, LD, TA, TD].sort());
  assert.deepEqual(sql(file, 'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'), [LA, LD, TD].sort().map(from => ({from_id: from, to_person_id: TA})).sort((a, b) => (a.from_id < b.from_id ? -1 : 1)), 'every retired id points at the survivor in one hop');
  assert.equal((await Store.resolvePersonId(envOf(file), LD)).id, TA);
  // Nothing was rewritten: the evidence, aliases and credits are the same rows (only the denormalized person_id moved).
  const strip = dump => JSON.stringify(JSON.parse(dump).map(row => { const {person_id, ...rest} = row; return rest; }));
  assert.equal(evidenceDump(file).length, before.evidence.length);
  assert.equal(aliasDump(file), before.aliases);
  assert.equal(creditDump(file), before.credits);
  assert.equal(strip(evidenceDump(file)), strip(before.evidence));
  assert.equal(count(file, 'person_record_external_id', `person_id<>'${TA}'`), 0);
  assert.equal(count(file, 'person_record_alias', `person_id<>'${TA}'`), 0);
  assert.equal(count(file, 'film_person_credit_record', `person_id<>'${TA}'`), 0);
  // The ledger is an append-only chain of membership changes.
  assert.deepEqual(sql(file, 'SELECT merge_id,parent_merge_id,kind,survivor_person_id,basis FROM person_merge ORDER BY seq'), [
    {merge_id: 'm:' + [TA, TD].join('+'), parent_merge_id: null, kind: 'merge', survivor_person_id: TA, basis: 'same_key'},
    {merge_id: 'm:letterboxd', parent_merge_id: null, kind: 'merge', survivor_person_id: LA, basis: 'same_key'},
    {merge_id: 'm:co-credit', parent_merge_id: 'm:letterboxd', kind: 'merge', survivor_person_id: TA, basis: 'co_credit'},
  ].map(row => (row.merge_id === 'm:co-credit' ? {...row, parent_merge_id: 'm:letterboxd'} : row)));
  // A replay of a consumed merge is a proven no-op: no revision change, no new row, and it never applies again.
  const replay = await Members.mergePersons(envOf(file), {mergeId: 'm:' + [TA, TD].join('+'), personIds: [TA, TD], expectedRevisions: {[TA]: 0, [TD]: 0}, basis: 'same_key', evidence: {note: 'fixture'}, at: '2027-01-01T00:00:00.000Z'});
  assert.equal(replay.already, true);
  assert.equal(count(file, 'person_merge'), 3);
  assert.equal(rev(file, TA), 3);
  assert.equal(await code(Members.mergePersons(envOf(file), {mergeId: 'm:' + [TA, TD].join('+'), personIds: [TA, TD], expectedRevisions: {}, basis: 'co_credit', at: AT})), 'person_merge_id_reused', 'a decision id is never reused for another decision');
}

// 3.2 lost revision race, bounds and guards: nothing is written, nothing is bumped
{
  const file = world();
  await seed(file);
  const snapshot = [evidenceDump(file), count(file, 'person_merge'), rev(file, TA)];
  assert.equal(await code(merge(file, [TA, TD], {expectedRevisions: {[TA]: 0, [TD]: 1}})), 'film_person_revision_conflict', 'the caller read a stale revision of one Person');
  assert.equal(await code(merge(file, [TA, TD], {expectedRevisions: {[TA]: 1}})), 'film_person_precondition', 'every listed Person needs its revision');
  assert.equal(await code(merge(file, [TA, TD], {guards: [{sql: '1=0', params: []}]})), 'film_person_precondition', 'a caller guard that does not hold');
  assert.equal(await code(merge(file, [TA, TA])), 'film_person_invalid');
  assert.equal(await code(merge(file, [TA, TD], {basis: 'name_only'})), 'film_person_invalid', 'a name is not a basis');
  assert.equal(await code(merge(file, [TA, 'person:tmdb_actor/404'])), 'film_person_precondition', 'an unknown Person');
  // Two different NATIVE values of one scheme are two humans, whatever bridge evidence says: the resolver does not join them.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q1', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  await write(file, {personId: 'person:tmdb_actor/191', expectedRevision: rev(file, 'person:tmdb_actor/191'), records: [{recordId: 'person:tmdb_actor/191', source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q1', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  assert.equal(await code(merge(file, [TA, 'person:tmdb_actor/191'], {basis: 'external_bridge'})), 'person_merge_unproven', 'a shared Wikidata item cannot join two native TMDB ids');
  assert.equal(count(file, 'person_merge'), snapshot[1]);
  assert.equal(count(file, 'person_redirect'), 0);
  assert.equal(members(file, 'person:tmdb_actor/191').join(), 'person:tmdb_actor/191');
  // Records of ONE native key are one human even where their bridge values disagree: native identity first, the disagreement stays provenance.
  await write(file, {personId: TD, expectedRevision: rev(file, TD), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q2', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  assert.equal((await merge(file, [TA, TD])).retired.length, 1);
  // Another merge between the caller's read and its commit moves the set: the history fence refuses the stale plan.
  const file2 = world();
  await seed(file2, [TA, TD, LA]);
  const stale = Members.mergePersons(envOf(file2), {mergeId: 'late', personIds: [TA, TD], expectedRevisions: revisions(file2, [TA, TD]), basis: 'same_key', evidence: {}, at: AT});
  await stale;
  assert.equal(await code(Members.mergePersons(envOf(file2), {mergeId: 'late2', personIds: [TA, LA], expectedRevisions: {[TA]: 1, [LA]: 1}, basis: 'co_credit', at: AT})), 'film_person_revision_conflict', 'the Person moved since the caller read it');
  assert.equal(await code(Members.mergePersons(envOf(file2), {mergeId: 'late3', personIds: [TA, TD], expectedRevisions: {[TA]: 2, [TD]: 2}, basis: 'same_key', at: AT})), 'film_person_precondition', 'a retired Person cannot be merged again');
  // A rejected bridge row cannot be the basis of a merge.
  const file3 = world();
  await seed(file3, [TA, LA]);
  await addBridge(file3, TA);
  await addBridge(file3, LA);
  await Members.rejectKeyRow(envOf(file3), {scheme: 'imdb_nm', value: IMDB, recordId: LA, source: 'owner', observedAt: AT, expectedRevisions: {[LA]: 2}, at: AT});
  assert.equal(await code(merge(file3, [TA, LA], {expectedRevisions: revisions(file3, [TA, LA])})), 'person_merge_unproven', 'a rejected bridge row links nothing, whatever basis the caller claims');
  // ADR 0242: a native row cannot be rejected, by the writer and by the schema alike.
  assert.equal(await code(Members.rejectKeyRow(envOf(file3), {scheme: 'tmdb_person', value: '190', recordId: TA, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file3, TA)}, at: AT})), 'person_native_key_fixed');
  assert.throws(() => exec(file3, `UPDATE person_record_external_id SET conflicting=1,trusted=0 WHERE record_id='${TA}' AND scheme='tmdb_person';`), /person_native_key_fixed/);
}

// AIR-946: a holder sweep must also clear an orphan claim that no member key can enumerate.
// It must not probe evidence for every unrelated claim or walk an entire evidence scheme.
{
  const file = world();
  await seed(file, [TA, LA]);
  const unrelated = 'person:tmdb_actor/191';
  await write(file, {personId: unrelated, expectedRevision: 0, records: [{recordId: unrelated, source: 'tmdb'}]});
  await addBridge(file, LA);
  exec(file, `DELETE FROM person_record_external_id WHERE record_id='${LA}' AND scheme='imdb_nm';`);
  assert.equal(count(file, 'person_key_claim', `value='${IMDB}'`), 1);
  const trace = [];
  const env = {DB: d1Standin(file, {onQuery: text => trace.push(text), onBatch: list => trace.push(...list.map(s => s.text))})};
  await Members.mergePersons(env, {mergeId: 'indexed', personIds: [TA, LA], expectedRevisions: revisions(file, [TA, LA]), basis: 'co_credit', at: AT});
  assert.equal(count(file, 'person_key_claim', `value='${IMDB}'`), 0);
  await Members.splitPerson(env, {splitId: 'undo', personId: TA, expectedRevision: rev(file, TA), separate: [LA], reverts: 'indexed', at: AT});
  assert.equal(count(file, 'person_key_claim', "value='191' AND person_id='person:tmdb_actor/191' AND revision=1"), 1);
  const statements = trace.filter(text => /\b(person_record_external_id|person_record|person_key_claim)\b/.test(text));
  const plans = sqliteSync(['-bail', file], {input: statements.map(text => 'EXPLAIN QUERY PLAN ' + text + ';').join('\n'), encoding: 'utf8'});
  assert.equal(plans.status, 0, plans.stderr);
  assert.doesNotMatch(plans.stdout, /SCAN (person_record_external_id|person_record|e|r)\b/);
  assert.doesNotMatch(plans.stdout, /person_record_external_id_by_key \(scheme=\?(?:\)| AND value>)/);
  const sweep = statements.find(text => text.startsWith('DELETE FROM person_key_claim WHERE person_id IN'));
  assert.ok(sweep);
  assert.doesNotMatch(sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + sweep + ';', encoding: 'utf8'}).stdout, /CORRELATED/);
}

// 3.3 late imports land on the right side of a later split, and a split restores every record with all of its rows
{
  const file = world();
  await seed(file, [TA, LA]);
  await merge(file, [TA, LA], {basis: 'co_credit'});
  // A late import after the merge targets the record of the merged Person and keeps the record id on every row.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: LA, source: 'tmdb', aliases: [{value: 'Клинт Иствуд', source: 'wikidata', type: 'label', language: 'ru', observedAt: AT}], credits: [{filmId: 'film:tmdb:2', role: 'director', source: 'tmdb', sourceOrdinal: 3, character: null, observedAt: AT}]}]});
  assert.equal(count(file, 'film_person_credit_record', `record_id='${LA}' AND person_id='${TA}'`), 2);
  const split = await Members.splitPerson(envOf(file), {splitId: 's:director', personId: TA, expectedRevision: rev(file, TA), separate: [LA], reverts: 'm:' + [TA, LA].join('+'), basis: 'split', at: AT});
  assert.equal(split.created.length, 1);
  const fresh = split.created[0].personId;
  assert.match(fresh, /^person:h\/[0-9a-f]{24}$/);
  assert.notEqual(fresh, LA, 'a retired id is never reused as a different Person');
  assert.deepEqual(members(file, fresh), [LA]);
  assert.deepEqual(members(file, TA), [TA]);
  assert.equal(count(file, 'film_person_credit_record', `record_id='${LA}' AND person_id='${fresh}'`), 2, 'the credit imported after the merge goes with its record');
  assert.equal(count(file, 'person_record_alias', `record_id='${LA}' AND person_id='${fresh}'`), 2, 'both the original and the late alias go with the record');
  assert.equal(count(file, 'person_record_external_id', `record_id='${LA}' AND person_id='${fresh}'`), 1);
  assert.deepEqual(sql(file, `SELECT merge_id,reverted_by FROM person_merge WHERE merge_id='m:${TA}+${LA}'`), [{merge_id: 'm:' + [TA, LA].join('+'), reverted_by: 's:director'}]);
  assert.deepEqual(sql(file, 'SELECT kind,survivor_person_id,basis FROM person_merge WHERE merge_id=\'s:director\''), [{kind: 'split', survivor_person_id: TA, basis: 'split'}]);
  assert.deepEqual(sql(file, 'SELECT record_id,from_person_id,to_person_id FROM person_merge_member WHERE merge_id=\'s:director\''), [{record_id: LA, from_person_id: TA, to_person_id: fresh}]);
  assert.deepEqual(sql(file, 'SELECT from_id,to_person_id FROM person_redirect'), [{from_id: LA, to_person_id: TA}], 'the redirect of the retired id survives the split and is never rewritten as another Person');
  assert.equal(rev(file, fresh), 1);
  assert.equal(await code(Members.splitPerson(envOf(file), {splitId: 's:director', personId: TA, expectedRevision: 0, separate: [LA], reverts: 'm:' + [TA, LA].join('+'), at: AT})), null, 'a replayed split is a proven no-op');
  assert.equal((await Members.splitPerson(envOf(file), {splitId: 's:director', personId: TA, expectedRevision: 0, separate: [LA], reverts: 'm:' + [TA, LA].join('+'), at: '2027-02-02T00:00:00.000Z'})).already, true);
  assert.equal(count(file, 'person_merge'), 2);
  // The ledger can merge the same records again: the revert mark of the old row is written once and never repeated.
  assert.equal(await code(Members.splitPerson(envOf(file), {splitId: 's:again', personId: TA, expectedRevision: rev(file, TA), separate: [TA], reverts: 'm:' + [TA, LA].join('+'), at: AT})), 'film_person_invalid', 'nothing would remain');
  // A split needs the revision of the Person; a lost race re-plans from the new membership and writes nothing.
  assert.equal(await code(Members.splitPerson(envOf(file), {splitId: 's:race', personId: fresh, expectedRevision: 7, separate: [LA], at: AT})), 'film_person_invalid');
}

// 3.4 scopes on one side and on both sides, and a split after an owner review and an AI result
{
  const file = world();
  await seed(file, [TA, LA]);
  await merge(file, [TA, LA], {basis: 'co_credit'});
  const facts = [
    {factId: 'owner:director-only', kind: 'owner_name', scope: [LA]},
    {factId: 'owner:both', kind: 'owner_name', scope: [TA, LA]},
    {factId: 'ai:both', kind: 'ai_localization', scope: [TA, LA]},
    {factId: 'ai:actor-only', kind: 'ai_localization', scope: [TA]},
  ];
  const split = await Members.splitPerson(envOf(file), {splitId: 's:scopes', personId: TA, expectedRevision: rev(file, TA), separate: [LA], facts, at: AT});
  const fresh = split.created[0].personId;
  assert.deepEqual(plain(split.scopes.transferred).map(item => [item.factId, item.personId]), [['ai:actor-only', TA], ['owner:director-only', fresh]]);
  assert.deepEqual(plain(split.scopes.held).map(item => item.factId), ['ai:both', 'owner:both']);
  assert.deepEqual(split.scopes.reviews.map(item => item.factId), ['owner:both'], 'only the owner fact asks the owner to re-apply it');
  assert.deepEqual(plain(split.scopes.rearm), [TA, fresh].sort(), 'both Persons are re-armed');
}

// 3.4b separated records that are still one human stay one new Person, even when the caller gives no resolver records
{
  const file = world();
  await seed(file, [LA, TA]);
  await merge(file, [TA, LA], {basis: 'co_credit'});
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  const done = await Members.splitPerson(envOf(file), {splitId: 's:pair', personId: TA, expectedRevision: rev(file, TA), separate: [TA, TD], at: AT});
  assert.equal(done.created.length, 1, 'TA and TD share a trusted key: one Person');
  assert.deepEqual(members(file, done.created[0].personId), [TA, TD].sort());
  assert.deepEqual(members(file, LA), []);
}

// 3.5 a split needs a set closed under native keys; a wrong cross-source link is corrected by detaching it (ADR 0242)
{
  const file = world();
  await seed(file);
  await merge(file, [TA, TD]);
  // The native pair is never torn apart.
  assert.equal(await code(Members.splitPerson(envOf(file), {splitId: 's:shared', personId: TA, expectedRevision: rev(file, TA), separate: [TD], at: AT})), 'person_split_native_key');
  assert.deepEqual(members(file, TA), [TA, TD].sort(), 'nothing moved');
  // A wrong cross-source link: the Letterboxd record joined the TMDB Person through a bridge key. The detach needs no prior rejection of the bridge rows.
  const file2 = world();
  await seed(file2, [TA, LA]);
  await addBridge(file2, TA);
  await addBridge(file2, LA);
  await merge(file2, [TA, LA], {basis: 'external_bridge'});
  const claim = () => sql(file2, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm'").map(row => row.person_id);
  assert.deepEqual(claim(), [TA]);
  const done = await Members.splitPerson(envOf(file2), {splitId: 's:bridge', personId: TA, expectedRevision: rev(file2, TA), separate: [LA], reverts: 'm:' + [TA, LA].join('+'), at: AT});
  assert.deepEqual(members(file2, done.created[0].personId), [LA]);
  assert.deepEqual(members(file2, TA), [TA]);
  assert.deepEqual(claim(), [], 'the bridge key is now ambiguous (two Persons hold it): it maps to no Person until the wrong row is rejected');
  assert.deepEqual(sql(file2, "SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person'").map(row => row.person_id), [TA], 'the native claim is untouched');
  await Members.rejectKeyRow(envOf(file2), {scheme: 'imdb_nm', value: IMDB, recordId: LA, source: 'owner', observedAt: AT, expectedRevisions: {[done.created[0].personId]: rev(file2, done.created[0].personId)}, at: AT});
  assert.deepEqual(claim(), [TA], 'rejecting the wrong row leaves the remaining holder as the key\'s Person');
  // Native-closed detach of a whole wrongly linked pair keeps every origin and the ledger.
  const file3 = world();
  await seed(file3, [TA, TD, LA]);
  await merge(file3, [TA, TD], {mergeId: 'm:native'});
  await merge(file3, [TA, LA], {mergeId: 'm:wrong', basis: 'co_credit'});
  const before = [creditDump(file3), aliasDump(file3), evidenceDump(file3)].join('|');
  const out = await Members.splitPerson(envOf(file3), {splitId: 's:pair', personId: TA, expectedRevision: rev(file3, TA), separate: [TA, TD], reverts: 'm:wrong', at: AT});
  assert.deepEqual(members(file3, out.created[0].personId), [TA, TD].sort(), 'the native pair leaves as one set');
  assert.deepEqual(members(file3, LA), []);
  assert.deepEqual(sql(file3, "SELECT merge_id,kind,reverted_by FROM person_merge ORDER BY seq").map(row => [row.merge_id, row.kind, row.reverted_by]), [['m:native', 'merge', null], ['m:wrong', 'merge', 's:pair'], ['s:pair', 'split', null]]);
  assert.equal([creditDump(file3), aliasDump(file3), evidenceDump(file3)].join('|'), before, 'no credit, alias or evidence row is lost or rewritten');
}

// 3.6 derived claims (and the canonical-mode owner refusal): merge and split recompute the claims in the same fenced batch
{
  const file = world({enforce: true});
  await seed(file, [LA, TA]);
  const claims = () => sql(file, 'SELECT scheme,value,person_id FROM person_key_claim ORDER BY scheme,value');
  assert.deepEqual(claims(), [{scheme: 'letterboxd_person', value: 'clint-eastwood', person_id: LA}, {scheme: 'tmdb_person', value: '190', person_id: TA}]);
  await merge(file, [TA, LA], {basis: 'co_credit'});
  assert.deepEqual(claims(), [{scheme: 'letterboxd_person', value: 'clint-eastwood', person_id: TA}, {scheme: 'tmdb_person', value: '190', person_id: TA}], 'both keys are claimed by the survivor, from the evidence');
  assert.equal(sql(file, "SELECT MIN(revision) m FROM person_key_claim")[0].m, 2);
  const split = await Members.splitPerson(envOf(file), {splitId: 's:claims', personId: TA, expectedRevision: rev(file, TA), separate: [LA], at: AT});
  const fresh = split.created[0].personId;
  assert.deepEqual(claims(), [{scheme: 'letterboxd_person', value: 'clint-eastwood', person_id: fresh}, {scheme: 'tmdb_person', value: '190', person_id: TA}], 'the claim follows the record to the new Person');
  // Competing owners never coexist: a second Person cannot be admitted with a claimed key, and the whole batch rolls back.
  const rows = count(file, 'person_record_external_id');
  assert.equal(await code(write(file, {personId: TD, expectedRevision: 0, records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]})), 'person_key_claim_conflict');
  assert.equal(count(file, 'person_record_external_id'), rows);
  // The resolver sees the collision and decides a same_key merge: the record is admitted under the Person that owns the key, then nothing competes.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  assert.equal(count(file, 'person_key_claim', "scheme='tmdb_person'"), 1);
  assert.deepEqual(members(file, TA), [TA, TD].sort());
}

// 3.6b AIR-764: the SQL-derived keys of merge/split (keysOfPersonsSql) and of the shadow paths obey KEY_FORMS exactly like claimsOfList
{
  // validKeySql accepts exactly what validKey accepts
  const corpus = [];
  const values = ['1', '0', '01', '190', '999999999999', '1000000000000', '12a', ' 1', '1 ', '', 'nm0000142', 'nm000014', 'nm00001420000', 'NM0000142', 'nm12345678901', 'Q1', 'Q0', 'Q43203', 'Q1234567890123', 'q1', 'Q1x', 'clint-eastwood', 'Ana de Armas', 'a.b_c-d', '-a', '.a', 'a/b', 'ä', 'Ж', 'a'.repeat(100), 'a'.repeat(101), "o'neil", 'a%', 'a*', 'a[1]', 'a]', 'a^'];
  for (const scheme of [...Store.SCHEMES, 'other']) for (const value of values) corpus.push([scheme, value]);
  const file = copyOf(chain);
  const got = sql(file, `SELECT k.scheme,k.value,${Keys.validKeySql('k')} AS ok FROM (SELECT json_extract(value,'$[0]') AS scheme,json_extract(value,'$[1]') AS value FROM json_each('${JSON.stringify(corpus).replace(/'/g, "''")}')) k`);
  assert.equal(got.length, corpus.length);
  for (const row of got) assert.equal(Boolean(row.ok), Keys.validKey(row.scheme, row.value), `validKeySql vs validKey: ${row.scheme} ${JSON.stringify(row.value)}`);
  assert.equal(Number(sql(file, `SELECT ${Keys.validKeySql('k')} AS ok FROM (SELECT 'tmdb_person' AS scheme,190 AS value) k`)[0].ok), 0, 'a non-text value is never a valid key');
  // an embedded NUL hides the suffix from SQLite length/GLOB: built with char(0) in SQL (JSON transport would not carry it), byte identity asserted with hex
  for (const [scheme, prefix] of [['tmdb_person', '190'], ['imdb_nm', 'nm0000142'], ['wikidata', 'Q1'], ['letterboxd_person', 'abc']]) {
    assert.equal(Keys.validKey(scheme, prefix + '\u0000bad'), false);
    const row = sql(file, `SELECT hex(k.value) AS h,${Keys.validKeySql('k')} AS ok FROM (SELECT '${scheme}' AS scheme,'${prefix}'||char(0)||'bad' AS value) k`)[0];
    assert.equal(row.h, Buffer.from(prefix + '\u0000bad').toString('hex').toUpperCase(), 'the value really carries the NUL and suffix');
    assert.equal(Number(row.ok), 0, `validKeySql rejects an embedded NUL: ${scheme}`);
  }

  const SP = 'person:actor/Ana de Armas', SD = 'person:actor/Joe Russo';
  const spacedWorld = async spaced => {
    const f = world({enforce: true});
    exec(f, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${spaced}','${spaced.slice(7)}',1,'${AT}');`);
    await seed(f, [TA]);
    await write(f, {personId: spaced, expectedRevision: 0, records: [{recordId: spaced, source: 'letterboxd', aliases: [{value: 'Clint Eastwood', source: 'letterboxd', type: 'credit', observedAt: AT}], credits: [{filmId: 'film:tmdb:1', role: spaced.includes('director') ? 'director' : 'actor', source: 'letterboxd', sourceOrdinal: 0, observedAt: AT}]}]});
    return f;
  };
  const claims = f => sql(f, 'SELECT scheme,value,person_id,revision FROM person_key_claim ORDER BY scheme,value');
  const f = await spacedWorld(SP);
  assert.equal(count(f, 'person_key_claim', "value LIKE '% %'"), 0, 'admission never claims a spaced slug');
  // an invalid bridge value stored outside the writers (legacy data) next to a valid one on the spaced record
  exec(f, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${SP}','${SP}','imdb_nm','nm 123',1,0,'letterboxd','bridge','${AT}','{}'),('${SP}','${SP}','wikidata','Q43203',1,0,'letterboxd','bridge','${AT}','{}');`);
  // merge of a valid native Person with the spaced record: valid keys go to the survivor native-first at its revision; the spaced native key and the invalid bridge value are never claimed
  await merge(f, [TA, SP], {basis: 'co_credit'});
  assert.deepEqual(members(f, TA), [SP, TA].sort());
  assert.deepEqual(claims(f), [{scheme: 'tmdb_person', value: '190', person_id: TA, revision: rev(f, TA)}, {scheme: 'wikidata', value: 'Q43203', person_id: TA, revision: rev(f, TA)}]);
  // a native record id with an embedded NUL emits no (truncated) key from keysOfPersonsSql, while valid native ids still do
  {
    const scratch = copyOf(chain).replace(/\.sqlite$/, '-nul.sqlite');
    exec(scratch, `CREATE TABLE person_record (record_id TEXT, person_id TEXT); CREATE TABLE person_record_external_id (record_id TEXT, person_id TEXT, scheme TEXT, value TEXT);
      INSERT INTO person_record VALUES ('person:actor/abc'||char(0)||'bad','p'),('person:tmdb_actor/190'||char(0)||'9','p'),('person:director/ok-slug','p'),('person:tmdb_director/191','p');`);
    const keys = sql(scratch, `SELECT scheme,hex(value) h FROM (${Keys.keysOfPersonsSql(1).replace(/\?/g, "'p'")}) ORDER BY scheme,h`);
    assert.deepEqual(keys, [{scheme: 'letterboxd_person', h: Buffer.from('ok-slug').toString('hex').toUpperCase()}, {scheme: 'tmdb_person', h: '313931'}]);
  }
  // split back out: the spaced record leaves with no native claim; the valid bridge claim follows its record
  const split = await Members.splitPerson(envOf(f), {splitId: 's:spaced', personId: TA, expectedRevision: rev(f, TA), separate: [SP], at: AT});
  const fresh = split.created[0].personId;
  assert.deepEqual(members(f, fresh), [SP]);
  assert.deepEqual(claims(f).map(row => [row.scheme, row.value, row.person_id]), [['tmdb_person', '190', TA], ['wikidata', 'Q43203', fresh]]);
  assert.equal(claims(f)[1].revision, rev(f, fresh));
  assert.equal(count(f, 'person_key_claim', "value LIKE '% %' OR value='nm 123'"), 0);
  // a trusted bridge value with an embedded NUL (legacy-shaped data) is never claimed by the SQL-derived path, neither whole nor truncated
  exec(f, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${SP}','${fresh}','imdb_nm','nm0000999'||char(0)||'bad',1,0,'letterboxd','bridge','${AT}','{}');`);
  for (const [text, params] of Keys.claimsOfKeys('SELECT scheme,value FROM person_record_external_id WHERE record_id=?', [SP], [])) exec(f, params.reduce((out, value) => out.replace('?', `'${value.replace(/'/g, "''")}'`), text) + ';');
  assert.equal(count(f, 'person_key_claim', "instr(value,char(0))>0 OR value LIKE 'nm0000999%'"), 0);
  assert.deepEqual(claims(f).map(row => [row.scheme, row.value, row.person_id]), [['tmdb_person', '190', TA], ['wikidata', 'Q43203', fresh]], 'valid claims unchanged');
  // a stored invalid claim of a merged Person (pre-fix data) is cleared with that Person's other claims, as every participant claim is, and the re-derivation does not re-create it
  const g = await spacedWorld(SD);
  exec(g, `INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('letterboxd_person','Joe Russo','${SD}',1);`);
  // a stale revision still refuses the batch whole (CAS unchanged)
  assert.equal(await code(Members.mergePersons(envOf(g), {mergeId: 'm:stale-spaced', personIds: [TA, SD], expectedRevisions: {[TA]: 0, [SD]: 1}, basis: 'co_credit', at: AT})), 'film_person_revision_conflict');
  await merge(g, [TA, SD], {basis: 'co_credit'});
  assert.deepEqual(claims(g), [{scheme: 'tmdb_person', value: '190', person_id: TA, revision: rev(g, TA)}]);
  assert.deepEqual(members(g, TA), [SD, TA].sort());
}

// 3.7 per-row rejection of a bridge assertion (ADR 0242): no whole-key quarantine, no correction generation; a native key is fixed
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
  const claim = () => sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'").map(row => row.person_id);
  const row = id => sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${id}' AND scheme='imdb_nm'`)[0];
  const reject = (observedAt, extra = {}) => Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt, provenance: {review: observedAt}, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const snapshot = () => JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, TA)]);
  assert.deepEqual(claim(), [TA]);
  // The rejection marks THAT row only; the corroborating row of the other record and the key's claim stand.
  const first = await reject('2026-12-06T10:00:00.000Z');
  assert.equal(first.already, false);
  assert.deepEqual([row(TD), row(TA), claim()], [{trusted: 0, conflicting: 1}, {trusted: 1, conflicting: 0}, [TA]]);
  assert.deepEqual(plain(first.revisions), {[TA]: 3});
  // Ordinary re-observation never re-trusts a rejected row, and a native row can neither be stored untrusted nor rejected.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: '2026-12-01T00:00:00.000Z'}]}]});
  assert.deepEqual(row(TD), {trusted: 0, conflicting: 1}, 'the source re-observed the row; it stays rejected');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', corrections: []}]})), 'film_person_invalid', 'there is no correction input');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, source: 'x', observedAt: AT}]}]})), 'person_native_key_fixed');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, conflicting: true, source: 'x', observedAt: AT}]}]})), 'person_native_key_fixed');
  // Invalid commands write nothing and bump nothing.
  const frozen = snapshot();
  assert.equal(await code(reject('2026-12-07T10:00:00.000Z', {expectedRevisions: {[TA]: 99}})), 'film_person_revision_conflict', 'a lost revision race re-plans from the new state');
  assert.equal(await code(reject('2026-12-07T10:00:00.000Z', {expectedRevisions: {[TD]: rev(file, TD)}})), 'film_person_precondition', 'the Person holding the row is the one fenced');
  assert.equal(await code(reject('2026-12-07T10:00:00.000Z', {recordId: 'person:tmdb_actor/404'})), 'film_person_precondition', 'a row that does not exist');
  assert.equal(await code(reject('2026-12-07T10:00:00.000Z', {scheme: 'nope'})), 'film_person_invalid');
  assert.equal(snapshot(), frozen);
  // Replay of the same source observation: a proven no-op, whatever the execution time or revision; a replay with a receipt is refused.
  const replay = await reject('2026-12-06T10:00:00.000Z', {at: '2027-03-03T00:00:00.000Z', expectedRevisions: {[TA]: 123}});
  assert.equal(replay.already, true);
  assert.equal(snapshot(), frozen);
  assert.equal(await code(reject('2026-12-06T10:00:00.000Z', {receiptMark: {}})), 'person_decision_consumed');
  // A genuinely new observation is a second event on the row, both kept in the history.
  assert.equal((await reject('2026-12-08T10:00:00.000Z')).already, false);
  const history = sql(file, `SELECT json_extract(e.value,'$.type') t,json_extract(e.value,'$.observedAt') o FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='${TD}' AND r.scheme='imdb_nm' ORDER BY e.key`);
  assert.deepEqual(history, [{t: 'conflict', o: '2026-12-06T10:00:00.000Z'}, {t: 'conflict', o: '2026-12-08T10:00:00.000Z'}]);
  assert.deepEqual([row(TD), claim()], [{trusted: 0, conflicting: 1}, [TA]]);
  // Rejecting the last trusted row of a bridge-only key leaves no claim.
  await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TA, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
  assert.deepEqual(claim(), []);
  // The correction protocol is gone.
  assert.equal(Members.correctKeyConflict, undefined);
  assert.equal(Members.readKeyConflict, undefined);
  assert.equal(Members.quarantineKey, undefined);
}

// 3.8 a rejection fences the Person holding the row, whichever Person holds the key's other rows
{
  const file = world();
  await seed(file, [TA, TD]);
  await addBridge(file, TA);
  await addBridge(file, TD);
  assert.equal(await code(Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT})), 'film_person_precondition', 'the holder of the named row is fenced, not the holder of another row');
  const done = await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: AT, expectedRevisions: {[TD]: rev(file, TD)}, at: AT});
  assert.deepEqual(plain(done.revisions), {[TD]: 3});
  assert.deepEqual(sql(file, "SELECT record_id,trusted,conflicting FROM person_record_external_id WHERE scheme='imdb_nm' ORDER BY record_id"), [{record_id: TA, trusted: 1, conflicting: 0}, {record_id: TD, trusted: 0, conflicting: 1}]);
  assert.equal(rev(file, TA), 2, 'the other Person is not bumped');
}

// 3.8b reversal of a mistaken rejection (ADR 0242, card S5): the same one-row command back; first-observation trust, provenance event, no whole-key state, replay and receipt proofs
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
  const row = id => sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${id}' AND scheme='imdb_nm'`)[0];
  const claim = () => sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'").map(item => item.person_id);
  const events = () => sql(file, `SELECT json_extract(e.value,'$.type') t,json_extract(e.value,'$.observedAt') o FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='${TD}' AND r.scheme='imdb_nm' ORDER BY e.key`);
  const reject = (observedAt, extra = {}) => Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const reverse = (observedAt, extra = {}) => Members.reverseKeyRowRejection(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt, provenance: {review: observedAt}, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const dump = () => JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, TA)]);
  // a row nobody rejected is never reversed, and a native row is fixed
  assert.equal(await code(reverse('2026-12-06T10:00:00.000Z')), 'film_person_precondition', 'nothing to reverse');
  assert.equal(await code(Members.reverseKeyRowRejection(envOf(file), {scheme: 'tmdb_person', value: '190', recordId: TA, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT})), 'person_native_key_fixed');
  await reject('2026-12-06T10:00:00.000Z');
  assert.deepEqual([row(TD), claim()], [{trusted: 0, conflicting: 1}, [TA]]);
  const frozen = dump();
  assert.equal(await code(reverse('2026-12-07T10:00:00.000Z', {expectedRevisions: {[TA]: 99}})), 'film_person_revision_conflict');
  assert.equal(await code(reverse('2026-12-07T10:00:00.000Z', {expectedRevisions: {[TD]: rev(file, TD)}})), 'film_person_precondition', 'the Person holding the row is the one fenced');
  assert.equal(await code(reverse('2026-12-07T10:00:00.000Z', {recordId: 'person:tmdb_actor/404'})), 'film_person_precondition');
  assert.equal(dump(), frozen, 'a refused reversal writes nothing');
  // the reversal restores the trust of the row's FIRST observation and keeps both events
  const done = await reverse('2026-12-07T10:00:00.000Z');
  assert.equal(done.already, false);
  assert.equal(done.restoredTrust, 1);
  assert.deepEqual([row(TD), row(TA), claim()], [{trusted: 1, conflicting: 0}, {trusted: 1, conflicting: 0}, [TA]]);
  assert.deepEqual(events(), [{t: 'conflict', o: '2026-12-06T10:00:00.000Z'}, {t: 'reversal', o: '2026-12-07T10:00:00.000Z'}]);
  assert.deepEqual(plain(done.revisions), {[TA]: 4});
  // replay of the same owner decision: a proven no-op whatever the time or revision; with a receipt it is refused
  const after = dump();
  const replay = await reverse('2026-12-07T10:00:00.000Z', {at: '2027-03-03T00:00:00.000Z', expectedRevisions: {[TA]: 123}});
  assert.equal(replay.already, true);
  assert.equal(dump(), after);
  assert.equal(await code(reverse('2026-12-07T10:00:00.000Z', {receiptMark: {}})), 'person_decision_consumed');
  // an ordinary re-observation keeps the restored row, and a LATER rejection wins over the consumed reversal: the old reversal is not applied twice
  await reject('2026-12-08T10:00:00.000Z');
  assert.deepEqual(row(TD), {trusted: 0, conflicting: 1});
  const stale = await reverse('2026-12-07T10:00:00.000Z', {expectedRevisions: {[TA]: 321}});
  assert.equal(stale.already, true);
  assert.deepEqual(row(TD), {trusted: 0, conflicting: 1}, 'a consumed reversal never undoes a later rejection');
  assert.equal((await reverse('2026-12-09T10:00:00.000Z')).already, false);
  assert.deepEqual(events().map(item => item.t), ['conflict', 'reversal', 'conflict', 'reversal']);
  assert.deepEqual([row(TD), claim()], [{trusted: 1, conflicting: 0}, [TA]]);
}

// 3.8c a rejected row that was UNTRUSTED when first observed is restored untrusted; reversal never invents trust
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: false, source: 'tmdb', obtained: 'bridge', observedAt: AT}]}]});
  await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
  const done = await Members.reverseKeyRowRejection(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: '2026-12-07T10:00:00.000Z', expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
  assert.equal(done.restoredTrust, 0);
  assert.deepEqual(sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`), [{trusted: 0, conflicting: 0}]);
  assert.deepEqual(sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm'"), [], 'an untrusted row backs no claim');
}

// 3.8d the reversal is the INVERSE of the rejected transition: the last legitimate trust before the active rejection, derived from the ordered history (independent review of the first slice)
{
  const T = n => `2026-12-0${n}T10:00:00.000Z`;
  const fresh = async trusted => {
    const file = world({enforce: true});
    await seed(file, [TA]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD, {trusted, observedAt: T(1)})]}]});
    return file;
  };
  const row = (file, id = TD) => sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${id}' AND scheme='imdb_nm'`)[0];
  const claim = file => sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000142'").map(item => item.person_id);
  const types = file => sql(file, `SELECT json_extract(e.value,'$.type') t FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='${TD}' AND r.scheme='imdb_nm' ORDER BY e.key`).map(item => item.t);
  const observe = (file, trusted, at) => write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD, {trusted, observedAt: at})]}]});
  const reject = (file, at, extra = {}) => Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: at, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const reverse = (file, at, extra = {}) => Members.reverseKeyRowRejection(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: at, provenance: {review: at}, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const dump = file => JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, TA)]);

  // A. trusted -> disproved by the source -> rejected -> reversed: the disproved trust is NOT resurrected and no claim is recreated
  {
    const file = await fresh(true);
    assert.deepEqual([row(file), claim(file)], [{trusted: 1, conflicting: 0}, [TA]]);
    await observe(file, false, T(2));
    assert.deepEqual([row(file), claim(file)], [{trusted: 0, conflicting: 0}, []]);
    await reject(file, T(3));
    const done = await reverse(file, T(4));
    assert.equal(done.restoredTrust, 0);
    assert.deepEqual([row(file), claim(file)], [{trusted: 0, conflicting: 0}, []], 'a bridge the source disproved stays disproved');
    assert.deepEqual(types(file), ['observation', 'conflict', 'reversal']);
  }
  // B. untrusted -> verified by the source -> rejected -> reversed: the verified assertion is restored and backs the claim again
  {
    const file = await fresh(false);
    assert.deepEqual([row(file), claim(file)], [{trusted: 0, conflicting: 0}, []]);
    await observe(file, true, T(2));
    assert.deepEqual([row(file), claim(file)], [{trusted: 1, conflicting: 0}, [TA]]);
    await reject(file, T(3));
    assert.deepEqual([row(file), claim(file)], [{trusted: 0, conflicting: 1}, []]);
    const done = await reverse(file, T(4));
    assert.equal(done.restoredTrust, 1, 'the later verification is kept, not the first observation');
    assert.deepEqual([row(file), claim(file)], [{trusted: 1, conflicting: 0}, [TA]]);
  }
  // C. repeated and consecutive rejections: one reversal undoes the active rejection state, and the trust follows the history through every cycle
  {
    const file = await fresh(true);
    await reject(file, T(2));
    await reject(file, T(3));
    assert.equal((await reverse(file, T(4))).restoredTrust, 1, 'two consecutive rejections, one reversal');
    await observe(file, false, T(5));
    await reject(file, T(6));
    assert.equal((await reverse(file, T(7))).restoredTrust, 0, 'the second cycle starts from the disproved trust');
    await observe(file, true, T(8));
    await reject(file, T(9));
    assert.equal((await reverse(file, '2026-12-10T10:00:00.000Z')).restoredTrust, 1);
    assert.deepEqual([row(file), claim(file)], [{trusted: 1, conflicting: 0}, [TA]]);
    assert.deepEqual(types(file), ['conflict', 'conflict', 'reversal', 'observation', 'conflict', 'reversal', 'observation', 'conflict', 'reversal']);
  }
  // D. a late first execution of an old reversal cannot clear a newer rejection: the revision the owner read is gone
  {
    const file = await fresh(true);
    await reject(file, T(2));
    const read = rev(file, TA);
    await reject(file, T(3));
    const frozen = dump(file);
    assert.equal(await code(reverse(file, T(4), {expectedRevisions: {[TA]: read}})), 'film_person_revision_conflict');
    assert.equal(dump(file), frozen);
    assert.deepEqual(row(file), {trusted: 0, conflicting: 1});
  }
  // E. a history that cannot prove the trust fails closed and writes nothing
  {
    const damage = async (label, mutate) => {
      const file = await fresh(true);
      await reject(file, T(2));
      const stored = JSON.parse(sql(file, `SELECT provenance_json p FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].p);
      mutate(stored);
      exec(file, `UPDATE person_record_external_id SET provenance_json='${JSON.stringify(stored).replace(/'/g, "''")}' WHERE record_id='${TD}' AND scheme='imdb_nm';`);
      const frozen = dump(file);
      assert.equal(await code(reverse(file, T(5))), 'film_person_precondition', label);
      assert.equal(dump(file), frozen, label + ': nothing written');
    };
    await damage('an unknown event type', stored => stored.events.push({type: 'wat', trusted: 1}));
    await damage('an observation with no trust bit', stored => stored.events.unshift({type: 'observation', trusted: 2}));
    await damage('a reversal with no rejection before it', stored => stored.events.unshift({type: 'reversal', trusted: 1}));
    await damage('a reversal whose recorded trust disagrees with the history', stored => stored.events.push({type: 'reversal', trusted: 0}, {type: 'conflict', trusted: 0}));
    await damage('no active rejection in the history', stored => { stored.events = []; });
    await damage('a missing first observation', stored => { delete stored.observation; });
    await damage('an event that is not an object', stored => stored.events.push('conflict'));
    await damage('an observation while the row is rejected', stored => stored.events.push({type: 'observation', trusted: 1}));
    await damage('a rejection that carries trust 1', stored => stored.events.push({type: 'conflict', trusted: 1}));
    await damage('a null event', stored => stored.events.push(null));
    await damage('an array event', stored => stored.events.push([]));
  }
  // F. a reversal is identified by its decision, not by the trust it restored: after the history changed, the old decision is consumed and never clears the newer rejection
  {
    const file = await fresh(true);
    await reject(file, T(2));
    await reverse(file, T(3));
    await observe(file, false, T(4));
    await reject(file, T(5));
    assert.deepEqual(row(file), {trusted: 0, conflicting: 1});
    const frozen = dump(file);
    assert.equal((await reverse(file, T(3), {expectedRevisions: {[TA]: 4242}})).already, true);
    assert.equal(dump(file), frozen, 'the consumed reversal changed nothing');
    assert.equal(await code(reverse(file, T(3), {receiptMark: {}})), 'person_decision_consumed');
  }
  // H. native first: a bridge row that points at a native holder is evidence, never ownership; rejecting and reversing it never moves or removes the native claim
  {
    const file = world({enforce: true});
    await seed(file, [TA, LA]);
    const nativeClaim = () => sql(file, "SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person' AND value='190'").map(item => item.person_id);
    await write(file, {personId: LA, expectedRevision: rev(file, LA), records: [{recordId: LA, source: 'letterboxd', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'letterboxd', obtained: 'bridge', observedAt: T(1)}]}]});
    assert.deepEqual(nativeClaim(), [TA], 'the native holder owns tmdb_person:190, the bridge row is admitted as evidence');
    const bridge = () => sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${LA}' AND scheme='tmdb_person' AND value='190'`)[0];
    await Members.rejectKeyRow(envOf(file), {scheme: 'tmdb_person', value: '190', recordId: LA, source: 'owner', observedAt: T(2), expectedRevisions: {[LA]: rev(file, LA)}, at: AT});
    assert.deepEqual([bridge(), nativeClaim()], [{trusted: 0, conflicting: 1}, [TA]]);
    const done = await Members.reverseKeyRowRejection(envOf(file), {scheme: 'tmdb_person', value: '190', recordId: LA, source: 'owner', observedAt: T(3), expectedRevisions: {[LA]: rev(file, LA)}, at: AT});
    assert.equal(done.restoredTrust, 1);
    assert.deepEqual([bridge(), nativeClaim()], [{trusted: 1, conflicting: 0}, [TA]], 'the reversal restores the bridge row and the native claim is still the native holder');
  }
  // G. in canonical mode a reversal that would make a second owner of a bridge-only key aborts and writes nothing
  {
    const file = world();
    await seed(file, [TA, LA]);
    await addBridge(file, TA, TA);
    await addBridge(file, LA, LA);
    await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: LA, source: 'owner', observedAt: T(2), expectedRevisions: {[LA]: rev(file, LA)}, at: AT});
    exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1;");
    const frozen = JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, LA), rev(file, TA)]);
    const failure = await code(Members.reverseKeyRowRejection(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: LA, source: 'owner', observedAt: T(3), expectedRevisions: {[LA]: rev(file, LA)}, at: AT}));
    assert.ok(/person_key_claim_conflict/.test(String(failure)), String(failure));
    assert.equal(JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, LA), rev(file, TA)]), frozen, 'the aborted batch is atomic');
  }
}

// 3.11 an owner `same` is what the owner-review authority STORED, read by the writer itself (AIR-756 S5): a caller never supplies it, and the batch pins the generation and the rows it was read from
{
  const T = '2026-12-05T09:00:00.000Z';
  const ownerWorld = ({mode = 'd1', writes = 'open', generation = 5, rows = [[LA, {roleLinks: [{id: TA, roleId: 'tmdb_actor/190', reason: 'owner_same_person', requestId: 'r1', at: T}]}]], ids = [TA, LA], state = 'unlinked'} = {}) => {
    const file = world();
    exec(file, `UPDATE owner_review_authority SET mode='${mode}',generation=${generation},writes='${writes}' WHERE id=1;`);
    for (const [key, payload, rowGeneration = generation] of rows) exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${key}','${(typeof payload === 'string' ? payload : JSON.stringify(payload)).replace(/'/g, "''")}',NULL,'${state}',${rowGeneration});`);
    return file;
  };
  const owned = async (options = {}) => { const file = ownerWorld(options); await seed(file, options.ids || [TA, LA]); return file; };
  const mergeOwner = (file, extra = {}) => merge(file, [TA, LA], {basis: 'owner', ...extra});
  const dumpAll = file => JSON.stringify([evidenceDump(file), count(file, 'person_merge'), count(file, 'person_redirect'), count(file, 'person_key_claim'), rev(file, TA), rev(file, LA)]);
  // 1. no stored decision: nothing proves it
  {
    const file = await owned({rows: []});
    const frozen = dumpAll(file);
    assert.equal(await code(mergeOwner(file)), 'person_merge_unproven', 'no owner row, no decision');
    assert.equal(dumpAll(file), frozen);
  }
  // 2. a stored link joins the two records: the merge is applied with basis owner and the exact owner evidence in the ledger digest
  {
    const file = await owned();
    const done = await mergeOwner(file);
    assert.equal(done.already, false);
    assert.deepEqual(plain(done.links).map(link => link.basis).sort(), ['owner']);
    const ledger = sql(file, "SELECT kind,basis,survivor_person_id,length(evidence_digest) n FROM person_merge")[0];
    assert.deepEqual([ledger.kind, ledger.basis, ledger.n], ['merge', 'owner', 64]);
    assert.deepEqual(members(file, done.survivor), [LA, TA].sort());
    // replay: a proven no-op; with a receipt it is refused
    assert.equal((await mergeOwner(file, {expectedRevisions: {[TA]: 999, [LA]: 999}})).already, true);
    assert.equal(await code(mergeOwner(file, {receiptMark: {}})), 'person_decision_consumed');
  }
  // 3. the link may be stored on either record
  {
    const file = await owned({rows: [[TA, {roleLinks: [{id: LA, reason: 'owner_same_person', at: T}]}]]});
    assert.equal((await mergeOwner(file)).already, false);
  }
  // 4. a held entry (the canonical row was not proven), a link to a record outside the decided set and a malformed link are no decision
  for (const [label, options] of [
    ['a held entry', {state: 'held'}],
    ['a link to a record outside the set', {rows: [[LA, {roleLinks: [{id: LD, at: T}]}]]}],
    ['a link to itself', {rows: [[LA, {roleLinks: [{id: LA}]}]]}],
    ['an entry with no links', {rows: [[LA, {localization: {value: 'x'}}]]}],
  ]) {
    const file = await owned(options);
    const frozen = dumpAll(file);
    assert.equal(await code(mergeOwner(file)), 'person_merge_unproven', label);
    assert.equal(dumpAll(file), frozen, label + ': nothing written');
  }
  // 5. the owner authority must be D1-authoritative and its rows readable; held writes still read
  for (const [label, options] of [
    ['mode r2', {mode: 'r2'}],
    ['a malformed payload', {rows: [[LA, '{not json']]}],
    ['a payload that is not an object', {rows: [[LA, '[]']]}],
    ['roleLinks that is not a list', {rows: [[LA, {roleLinks: 'x'}]]}],
    ['a link with no id', {rows: [[LA, {roleLinks: [{roleId: 'tmdb_actor/190'}]}]]}],
    ['a link that is not a Person record id', {rows: [[LA, {roleLinks: [{id: 'film:tmdb:1'}]}]]}],
    ['a stale row generation (ADR 0081 decision 3)', {rows: [[LA, {roleLinks: [{id: TA, at: T}]}, 4]]}],
    ['mixed row generations', {rows: [[LA, {roleLinks: [{id: TA, at: T}]}], [TA, {}, 4]]}],
  ]) {
    const file = await owned(options);
    const frozen = dumpAll(file);
    assert.equal(await code(mergeOwner(file)), 'person_owner_authority_unavailable', label);
    assert.equal(dumpAll(file), frozen);
  }
  assert.equal((await mergeOwner(await owned({writes: 'held'}))).already, false, 'a load that holds owner writes does not stop a read');
  // 6. a caller never supplies a decision, with or without a stored one
  {
    const file = await owned();
    assert.equal(await code(mergeOwner(file, {...ownerSame(TA, LA)})), 'person_owner_authority_unavailable');
    assert.equal(count(file, 'person_merge'), 0);
  }
  // 7. a commit of the owner-review domain between the read and the batch (a decision changed, removed, or the authority moved) fails the batch and writes nothing
  for (const [label, change] of [
    ['a new generation with the same rows', "UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;"],
    ['the decision removed', "DELETE FROM owner_review_entry WHERE kind='person';"],
    ['an extra owner row for a decided record', `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${TA}','{}',NULL,'unlinked',5);`],
    ['the authority back to r2', "UPDATE owner_review_authority SET mode='r2' WHERE id=1;"],
  ]) {
    const file = await owned();
    const frozen = dumpAll(file);
    const racing = {DB: d1Standin(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, change); } }})};
    const failure = await code(Members.mergePersons(racing, {mergeId: 'm:race', personIds: [TA, LA], expectedRevisions: revisions(file, [TA, LA]), basis: 'owner', at: AT}));
    assert.equal(failure, 'film_person_precondition', label);
    assert.equal(count(file, 'person_merge'), 0, label + ': no ledger row');
    assert.equal(dumpAll(file), frozen, label + ': nothing written');
  }
  // 7b. same-count replacement by a stale-generation row between the read and the batch fails the batch (the row generations are fenced, not only the marker and the count)
  {
    const file = await owned();
    const frozen = dumpAll(file);
    const racing = {DB: d1Standin(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, "UPDATE owner_review_entry SET generation=4 WHERE kind='person';"); } }})};
    assert.equal(await code(Members.mergePersons(racing, {mergeId: 'm:stale', personIds: [TA, LA], expectedRevisions: revisions(file, [TA, LA]), basis: 'owner', at: AT})), 'film_person_precondition');
    assert.equal(dumpAll(file), frozen);
  }
  // 9. the ledger digest binds the exact owner evidence: another generation, or a stored link that does not concern the decided set, changes what is proven
  {
    const digestOf = async options => { const file = await owned(options); await mergeOwner(file); return sql(file, 'SELECT evidence_digest d FROM person_merge')[0].d; };
    const base = await digestOf({});
    assert.equal(base, await digestOf({}), 'the digest is deterministic');
    assert.notEqual(base, await digestOf({generation: 6}), 'the digest binds the owner-review generation');
    { const file = await owned({rows: [[LA, {roleLinks: [{id: TA, roleId: 'tmdb_actor/190', reason: 'owner_same_person', requestId: 'r1', at: T}, {id: LD, at: T}]}]]}); assert.equal(await code(mergeOwner(file)), 'person_merge_unproven', 'a relevant link that leaves the set refuses'); }
  }
  // 10. a marker that moves while the rows are read is not a consistent read
  {
    const file = await owned();
    let reads = 0;
    const env = {DB: d1Standin(file, {onQuery: async text => { if (/FROM owner_review_entry/.test(text) && reads++ === 0) exec(file, 'UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;'); }})};
    assert.equal(await code(Members.mergePersons(env, {mergeId: 'm:moving', personIds: [TA, LA], expectedRevisions: revisions(file, [TA, LA]), basis: 'owner', at: AT})), 'person_owner_authority_unavailable');
    assert.equal(count(file, 'person_merge'), 0);
  }
  // 11. relevant owner links are never dropped (PR #1311): a stored link that leaves the decided set refuses the command with nothing written; the owner corrects it explicitly, the writer never picks a winner
  {
    const B = 'person:actor/zed', C = 'person:actor/abe', C2 = 'person:director/zed';
    const link = (id, extra = {}) => ({roleLinks: [{id, at: T, reason: 'owner_same_person', ...extra}]});
    const person = (file, id) => exec(file, `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');`);
    const graph = async (rows, ids) => { const file = ownerWorld({rows}); ids.forEach(id => person(file, id)); await seed(file, ids); return file; };
    // contradictory owner evidence (A is linked to two Letterboxd records): whichever pair is proposed, a relevant link leaves it, and the full set joins two native values
    for (const [label, rows] of [
      ['links stored on A', [[TA, {roleLinks: [{id: B, at: T}, {id: C, at: T}]}]]],
      ['links stored on the other side', [[B, link(TA)], [C, link(TA)]]],
    ]) {
      const file = await graph(rows, [TA, B, C]);
      const frozen = dumpAll(file);
      for (const set of [[TA, B], [TA, C], [TA, B, C]]) assert.equal(await code(merge(file, set, {basis: 'owner'})), 'person_merge_unproven', label + ': ' + set.length + ' records');
      assert.equal(dumpAll(file), frozen, label + ': nothing written');
    }
    // incomplete evidence: A-B and B-C2; the pair is refused, the complete set is applied
    {
      const file = await graph([[TA, link(B)], [B, link(C2)]], [TA, B, C2]);
      const frozen = dumpAll(file);
      assert.equal(await code(merge(file, [TA, B], {basis: 'owner'})), 'person_merge_unproven', 'a relevant link leaves the set');
      assert.equal(dumpAll(file), frozen);
      assert.equal((await merge(file, [TA, B, C2], {basis: 'owner'})).already, false);
    }
    // a link to a record that is not stored is a relevant link too: refused
    {
      const file = await graph([[TA, link(B)], [B, link('person:role/ghost')]], [TA, B]);
      const frozen = dumpAll(file);
      assert.equal(await code(merge(file, [TA, B], {basis: 'owner'})), 'person_merge_unproven');
      assert.equal(dumpAll(file), frozen);
    }
    // a late owner row (a new decision about a decided record) after the read fails the batch
    {
      const file = await graph([[TA, link(B)]], [TA, B, C]);
      const racing = {DB: d1Standin(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${C}','${JSON.stringify(link(TA))}',NULL,'unlinked',5);`); } }})};
      assert.equal(await code(Members.mergePersons(racing, {mergeId: 'm:late-owner', personIds: [TA, B], expectedRevisions: revisions(file, [TA, B]), basis: 'owner', at: AT})), 'film_person_precondition');
      assert.equal(count(file, 'person_merge'), 0);
    }
    // more owner rows than the safety bound is a technical refusal, not an identity verdict
    {
      const file = ownerWorld({rows: [[LA, link(TA)]]});
      await seed(file, [TA, LA]);
      exec(file, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100) INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) SELECT 'person','person:actor/bulk'||i,'{}',NULL,'unlinked',5 FROM n;");
      assert.equal(await code(merge(file, [TA, LA], {basis: 'owner'})), 'film_person_bounded');
    }
  }
  // 8. an owner `same` never joins two distinct native values of one scheme (ADR 0242): the stored link is not accepted
  {
    const N = 'person:tmdb_actor/191';
    const file = ownerWorld({rows: [[N, {roleLinks: [{id: TA, at: T}]}]]});
    await seed(file, [TA, N]);
    const frozen = dumpAll(file);
    assert.equal(await code(merge(file, [TA, N], {basis: 'owner'})), 'person_merge_unproven');
    assert.equal(dumpAll(file), frozen);
  }
}

// 3.9 the proofs travel INSIDE the batch: a concurrent writer that slips in between the plan and the commit (without a revision bump) is still refused
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  const racing = inject => ({DB: d1Standin(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, inject); } }})});
  // The row's history is damaged by a concurrent writer after the plan: the in-batch history proof fails and nothing is rejected.
  const before = evidenceDump(file);
  const raced = racing(`UPDATE person_record_external_id SET provenance_json='not json' WHERE record_id='${TD}' AND scheme='imdb_nm';`);
  assert.equal(await code(Members.rejectKeyRow(raced, {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT})), 'film_person_precondition');
  assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 0);
  assert.notEqual(evidenceDump(file), before, 'only the concurrent writer changed the row');
  // A record leaves its Person between the plan and the commit of a merge: the membership proof fails and nothing moves.
  const file2 = world();
  await seed(file2, [TA, TD, LA]);
  exec(file2, `UPDATE person SET role_id=role_id WHERE id='${TA}';`);
  const moved = {DB: d1Standin(file2, {onBatch: async () => { if (!moved.done) { moved.done = true; exec(file2, `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/191','${TD}','tmdb','${AT}','${AT}') ON CONFLICT(record_id) DO UPDATE SET person_id='${TD}';`); } }})};
  assert.equal(await code(Members.mergePersons(moved, {mergeId: 'raced', personIds: [TA, TD], expectedRevisions: revisions(file2, [TA, TD]), basis: 'same_key', evidence: {}, at: AT})), 'film_person_precondition');
  assert.equal(count(file2, 'person_merge'), 0);
  assert.equal(count(file2, 'person_redirect'), 0);
}

// 3.10 review counterexamples (PR #1242): the writers decide identity from STORED evidence, never from the caller's basis or evidence
{
  const mark = id => ({requestId: 'req-1', attempt: 1, now: AT, target: {kind: 'person', id}});
  // (a) a forged basis between unrelated humans, an empty proof and a name-only link are refused and write nothing
  const file = world();
  await seed(file, [TA, TD, LA, LD, 'person:tmdb_actor/191']);
  const snapshot = () => [evidenceDump(file), count(file, 'person_merge'), count(file, 'person_redirect'), rev(file, TA)].join('|');
  const before = snapshot();
  assert.equal(await code(merge(file, [TA, 'person:tmdb_actor/191'], {basis: 'same_key'})), 'person_merge_unproven', 'different trusted keys are not one human, whatever the caller claims');
  assert.equal(await code(merge(file, [TA, LA], {basis: 'same_key'})), 'person_merge_unproven', 'a co-credit link is not a same_key link');
  assert.equal(await code(merge(file, [TA, LA], {basis: 'owner'})), 'person_owner_authority_unavailable', 'an owner basis is judged by the stored owner-review rows, and the authority is not D1-authoritative here');
  assert.equal(await code(merge(file, [TA, LA], {basis: 'owner', ...ownerSame(TA, LA), decisions: []})), 'person_owner_authority_unavailable', 'a caller never supplies a decision');
  assert.equal(snapshot(), before);
  // (b) a co-credit through a Film whose identity is NOT verified is no proof (its Film has no TMDB identity)
  const file2 = world();
  await seed(file2, [TA, LA]);
  exec(file2, "UPDATE film SET canonical_identity=NULL WHERE id='film:tmdb:1';");
  assert.equal(await code(merge(file2, [TA, LA], {basis: 'co_credit'})), 'person_merge_unproven', 'an unverified Film is not co-credit evidence');
  assert.equal(count(file2, 'person_merge'), 0);
  // (c) evidence that changes between the read and the commit fails the batch instead of merging on a stale proof
  const file3 = world();
  await seed(file3, [TA, LA]);
  await addBridge(file3, TA);
  await addBridge(file3, LA);
  // A native row is fixed: the schema refuses to distrust it, so only a bridge row can be distrusted after the read.
  assert.throws(() => exec(file3, `UPDATE person_record_external_id SET trusted=0 WHERE record_id='${TA}' AND scheme='tmdb_person';`), /person_native_key_fixed/);
  const racing = {DB: d1Standin(file3, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file3, `UPDATE person_record_external_id SET trusted=0 WHERE record_id='${LA}' AND scheme='imdb_nm';`); } }})};
  assert.equal(await code(Members.mergePersons(racing, {mergeId: 'race-evidence', personIds: [TA, LA], expectedRevisions: revisions(file3, [TA, LA]), basis: 'external_bridge', at: AT})), 'film_person_precondition', 'a bridge row distrusted after the read');
  assert.equal(count(file3, 'person_merge'), 0);
  assert.equal(members(file3, LA).join(), LA);
  // a Film verified at the read and not verified at the commit
  const file4 = world();
  await seed(file4, [TA, LA]);
  const unverify = {DB: d1Standin(file4, {onBatch: async () => { if (!unverify.done) { unverify.done = true; exec(file4, "UPDATE film SET canonical_identity=NULL WHERE id='film:tmdb:1';"); } }})};
  assert.equal(await code(Members.mergePersons(unverify, {mergeId: 'race-film', personIds: [TA, LA], expectedRevisions: revisions(file4, [TA, LA]), basis: 'co_credit', at: AT})), 'film_person_precondition', 'a Film unverified after the read');
  assert.equal(count(file4, 'person_merge'), 0);
  // (d) a replay is proven under the same guards and authority, and never carries a receipt
  const done = world();
  await seed(done, [TA, TD]);
  await merge(done, [TA, TD], {mergeId: 'consumed'});
  const same = {mergeId: 'consumed', personIds: [TA, TD], expectedRevisions: {}, basis: 'same_key', at: AT};
  assert.equal((await Members.mergePersons(envOf(done), same)).already, true);
  assert.equal(await code(Members.mergePersons(envOf(done), {...same, guards: [{sql: '1=0', params: []}]})), 'film_person_precondition', 'a replay still carries the caller guards');
  assert.equal(await code(Members.mergePersons(envOf(done), {...same, receiptMark: mark(TA)})), 'person_decision_consumed', 'a replay cannot settle a receipt, so it refuses one');
  const drift = {DB: d1Standin(done, {onBatch: async statements => { if (!drift.done && statements.some(item => /person_merge_member/.test(item.text))) { drift.done = true; exec(done, "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1;"); } }})};
  assert.ok(await code(Members.mergePersons(drift, same)), 'a replay is refused when the person authority moved after it was read');
  // a decision id is not reusable for different content
  const reuse = world();
  await seed(reuse, [TA, TD]);
  await merge(reuse, [TA, TD], {mergeId: 'consumed'});
  assert.equal(await code(Members.mergePersons(envOf(reuse), {...same, personIds: [TA, 'person:tmdb_actor/191']})), 'person_merge_id_reused');
  // the same for a split replay carrying a receipt
  const sp = world();
  await seed(sp, [TA, LA]);
  await merge(sp, [TA, LA], {basis: 'co_credit', mergeId: 'm1'});
  const first = await Members.splitPerson(envOf(sp), {splitId: 's1', personId: TA, expectedRevision: rev(sp, TA), separate: [LA], reverts: 'm1', at: AT});
  assert.equal(first.already, false);
  assert.equal(await code(Members.splitPerson(envOf(sp), {splitId: 's1', personId: TA, expectedRevision: 0, separate: [LA], reverts: 'm1', at: AT, receiptMark: mark(TA)})), 'person_decision_consumed');
  assert.equal(await code(Members.splitPerson(envOf(sp), {splitId: 's1', personId: TA, expectedRevision: 0, separate: [LA], reverts: 'm1', at: AT, guards: [{sql: '1=0', params: []}]})), 'film_person_precondition');
}

// 3.11 second review (PR #1242): identity proof beyond the listed set, complete split evidence, per-record conflict tokens, guards on all four commands
{
  const C = 'person:tmdb_actor/191';
  const keyWrite = (file, person, record, extra) => write(file, {personId: person, expectedRevision: rev(file, person), records: [{recordId: record, source: 'tmdb', ...extra}]});
  // (a) a REJECTED bridge row on a Person OUTSIDE the merge set is no veto: the native pair is one human by its own id (ADR 0242)
  const file = world();
  await seed(file, [TA, TD, C]);
  await keyWrite(file, C, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, conflicting: true, source: 'owner', observedAt: AT}]});
  const joined = await merge(file, [TA, TD]);
  assert.deepEqual(plain(joined.retired), [TD], 'native first: a rejected row of a third Person cannot unseat the native mapping');
  assert.equal(sql(file, `SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person' AND value='190'`)[0].person_id, TA);
  // the same outside row arriving between the read and the commit is refused by the outside fence in the batch
  const file2 = world();
  await seed(file2, [TA, TD, C]);
  const late = {DB: d1Standin(file2, {onBatch: async statements => { if (!late.done && statements.some(item => /person_merge_member|INSERT INTO person_merge /.test(item.text))) { late.done = true; exec(file2, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${C}','${C}','tmdb_person','190',0,1,'owner','owner','${AT}','{"events":[]}');`); } }})};
  assert.equal(await code(Members.mergePersons(late, {mergeId: 'late-quarantine', personIds: [TA, TD], expectedRevisions: revisions(file2, [TA, TD]), basis: 'same_key', at: AT})), 'film_person_precondition', 'an outside row arriving before commit changes the exact holder set');
  assert.equal(count(file2, 'person_merge'), 0);
  // an erroneous bridge on an outside Person (native 191 asserting 190) is a computed candidate, not a join: the native pair merges
  const file3 = world();
  await seed(file3, [TA, TD, C]);
  await keyWrite(file3, C, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT}]});
  assert.deepEqual(plain((await merge(file3, [TA, TD])).retired), [TD], 'the wrong bridge of C does not block 190');
  assert.equal(sql(file3, `SELECT person_id FROM person_key_claim WHERE scheme='tmdb_person' AND value='190'`)[0].person_id, TA);
  // a compatible third holder (a Letterboxd record asserting the same TMDB person) would join: the set is incomplete, not provable
  const file3b = world();
  await seed(file3b, [TA, TD, LA]);
  await write(file3b, {personId: LA, expectedRevision: rev(file3b, LA), records: [{recordId: LA, source: 'letterboxd', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT}]}]});
  assert.equal(await code(merge(file3b, [TA, TD])), 'person_merge_unproven', 'a third Person that the evidence joins must be in the set');
  // (b) ambiguous co-credit: another record of the same Film and role with the same name competes
  const file4 = world();
  await seed(file4, [TA, LA, C]);
  assert.equal(await code(merge(file4, [TA, LA], {basis: 'co_credit'})), 'person_merge_unproven', 'a competing same-name credit in the same Film and role makes the co-credit ambiguous');
  assert.equal(count(file4, 'person_merge'), 0);
  // (c) a caller never supplies an owner decision: `decisions` is refused for any basis, with or without a guard (a stored owner `same` is read by the writer itself, see 3.11)
  const owner = world();
  await seed(owner, [TA, TD, LA]);
  const forged = {decisions: [{personIds: [TD, LA], verdict: 'same', at: AT, basis: 'owner_review'}], guards: [{sql: '1=1', params: []}]};
  assert.equal(await code(merge(owner, [TA, TD], {...forged})), 'person_owner_authority_unavailable');
  assert.equal(await code(merge(owner, [TA, TD], {basis: 'owner', ...forged})), 'person_owner_authority_unavailable', 'a caller never supplies a decision, whatever the basis');
  assert.equal(await code(Members.splitPerson(envOf(owner), {splitId: 's:forged', personId: TA, expectedRevision: rev(owner, TA), separate: [TD], at: AT, ...forged})), 'person_owner_authority_unavailable');
  assert.equal(count(owner, 'person_merge'), 0);
  // (d) ADR 0242: native identity of a STORED record is unconditional, with or without an explicit key row.
  const bareWrite = (file, id, extra = {}) => write(file, {personId: id, expectedRevision: 0, records: [{recordId: id, source: source(id), aliases: [{value: 'Clint Eastwood', source: source(id), type: 'credit', observedAt: AT}], ...extra}]});
  const bare = world();
  await bareWrite(bare, TA); await bareWrite(bare, TD);
  const nativeMerge = await merge(bare, [TA, TD]);
  assert.ok(nativeMerge.links.every(link => link.basis === 'same_key'), 'a native pair with no explicit row joins by same_key');
  // two DISTINCT bare native ids never merge through a shared bridge key
  const T191 = 'person:tmdb_actor/191';
  const distinct = world();
  await bareWrite(distinct, TA, {externalIds: [bridgeRow(TA)]}); await bareWrite(distinct, T191, {externalIds: [bridgeRow(T191)]});
  assert.equal(await code(merge(distinct, [TA, T191], {basis: 'external_bridge'})), 'person_merge_unproven', 'distinct bare native ids are never one human');
  assert.equal(count(distinct, 'person_merge'), 0);
  // an outside bare native holder blocks an incomplete merge (TD would join TA)
  const outside = world();
  await bareWrite(outside, TA, {externalIds: [bridgeRow(TA)]}); await bareWrite(outside, LA, {externalIds: [bridgeRow(LA)]}); await bareWrite(outside, TD);
  assert.equal(await code(merge(outside, [TA, LA], {basis: 'external_bridge'})), 'person_merge_unproven', 'the bare native TD of the same key joins TA: the set is incomplete');
  // a bare native holder that arrives between the read and the commit fails the fenced batch
  const arrival = world();
  await bareWrite(arrival, TA, {externalIds: [bridgeRow(TA)]}); await bareWrite(arrival, LA, {externalIds: [bridgeRow(LA)]});
  const arrives = {DB: d1Standin(arrival, {onBatch: async statements => { if (!arrives.done && statements.some(item => /INSERT INTO person_merge /.test(item.text))) { arrives.done = true; exec(arrival, `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${TD}','${TD}','tmdb','${AT}','${AT}');`); } }})};
  assert.equal(await code(Members.mergePersons(arrives, {mergeId: 'late-native', personIds: [TA, LA], expectedRevisions: revisions(arrival, [TA, LA]), basis: 'external_bridge', at: AT})), 'film_person_precondition', 'a native holder arriving before commit changes the exact holder set');
  assert.equal(count(arrival, 'person_merge'), 0);
  // second review: the fenced writer with competing holders. L asserts BOTH 190 and 191; the bare native holders A (190) and B (191) are outside or inside the set.
  const bridgeKeys = (...values) => values.map(value => ({scheme: 'tmdb_person', value, trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT}));
  const L2 = LA, T191b = 'person:tmdb_actor/191';
  const rival = world();
  await bareWrite(rival, TA); await bareWrite(rival, T191b); await bareWrite(rival, L2, {externalIds: bridgeKeys('190', '191')});
  assert.equal(await code(merge(rival, [L2, TA], {basis: 'external_bridge'})), 'person_merge_unproven', 'an arbitrary merge of L with one of two plausible targets is refused');
  assert.equal(await code(merge(rival, [L2, T191b], {basis: 'external_bridge'})), 'person_merge_unproven');
  assert.equal(await code(merge(rival, [L2, TA, T191b], {basis: 'external_bridge'})), 'person_merge_unproven', 'two native identities are never one human');
  assert.equal(count(rival, 'person_merge'), 0);
  // third review: three plausible targets (Letterboxd slugs), merging the native record with any one of them is refused
  const triple = world();
  const SLUGS = ['person:actor/a', 'person:actor/b', 'person:actor/c'];
  exec(triple, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${SLUGS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  await bareWrite(triple, TA);
  for (const slug of SLUGS) await bareWrite(triple, slug, {externalIds: bridgeKeys('190')});
  for (const other of SLUGS) assert.equal(await code(merge(triple, [TA, other], {basis: 'external_bridge'})), 'person_merge_unproven', 'one of three competing targets is never selected');
  assert.equal(count(triple, 'person_merge'), 0);
  // the positive writer case: B (native 191) carries a wrong 190 and an independent LB record asserts 191: 191 + LB merge although A (190) is an outside bare holder
  const positive = world();
  await bareWrite(positive, TA); await bareWrite(positive, T191b, {externalIds: bridgeKeys('190')}); await bareWrite(positive, L2, {externalIds: bridgeKeys('191')});
  const joinedPositive = await merge(positive, [T191b, L2], {basis: 'external_bridge'});
  assert.ok(joinedPositive.links.some(link => link.key === 'tmdb_person:191' && link.basis === 'external_bridge'), 'the compatible LB link merges despite the wrong 190');
  // (e) split regroups by the complete evidence: co-credit between two separated records keeps them one Person
  const split = world();
  await seed(split, [TA, LA]);
  await merge(split, [TA, LA], {basis: 'co_credit', mergeId: 'm:cc'});
  await keyWrite(split, TA, C, {externalIds: [{scheme: 'tmdb_person', value: '191', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Another Person', source: 'tmdb', type: 'credit', observedAt: AT}]});
  const out = await Members.splitPerson(envOf(split), {splitId: 's:cc', personId: TA, expectedRevision: rev(split, TA), separate: [LA, TA], at: AT});
  assert.equal(out.created.length, 1, 'two separated records that are one human by a verified co-credit stay one new Person');
  assert.deepEqual(plain(out.created[0].recordIds), [LA, TA].sort());
  assert.deepEqual(members(split, TA), [C]);
  // a rejected row on a staying record changes nothing: the separated native pair is one human by its own ids
  const quarantined = world();
  await seed(quarantined, [TA, TD]);
  await merge(quarantined, [TA, TD], {mergeId: 'm:key'});
  await keyWrite(quarantined, TA, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, conflicting: true, source: 'owner', observedAt: AT}]});
  const apart = await Members.splitPerson(envOf(quarantined), {splitId: 's:quarantined', personId: TA, expectedRevision: rev(quarantined, TA), separate: [TA, TD], at: AT});
  assert.equal(apart.created.length, 1, 'the native pair stays one Person; a rejected bridge row on the staying record is not evidence');
  // (f) replay identity includes the command: the same id with another command is refused even where the membership matches
  const replay = world();
  await seed(replay, [TA, TD]);
  await merge(replay, [TA, TD], {mergeId: 'r1'});
  assert.equal(await code(Members.mergePersons(envOf(replay), {mergeId: 'r1', personIds: [TA, TD], expectedRevisions: {}, basis: 'external_bridge', at: AT})), 'person_merge_id_reused');
  // (g) per-row tokens: the same source observation delivered to another record is a rejection of THAT record's row, and a redelivery to the first is a no-op
  const gen = world();
  await seed(gen, [TA, TD]);
  await addBridge(gen, TA);
  await addBridge(gen, TD);
  const q = (record, observedAt, extra = {}) => Members.rejectKeyRow(envOf(gen), {scheme: 'imdb_nm', value: IMDB, recordId: record, source: 'owner', observedAt, expectedRevisions: {[record]: rev(gen, record)}, at: AT, ...extra});
  assert.equal((await q(TD, '2026-12-06T10:00:00.000Z')).already, false);
  assert.equal((await q(TA, '2026-12-06T10:00:00.000Z')).already, false, 'the same observation first delivered to the other record is its own rejection');
  assert.equal((await q(TD, '2026-12-06T10:00:00.000Z')).already, true);
  assert.deepEqual(sql(gen, "SELECT record_id,trusted,conflicting FROM person_record_external_id WHERE scheme='imdb_nm' ORDER BY record_id"), [{record_id: TA, trusted: 0, conflicting: 1}, {record_id: TD, trusted: 0, conflicting: 1}]);
  assert.equal(count(gen, 'person_key_claim', "scheme='imdb_nm'"), 0, 'no trusted row is left: no claim');
  // (h) the old source evidence does not undo a rejection through the S1 upsert
  const post = world();
  await seed(post, [TA, TD]);
  await addBridge(post, TA);
  await addBridge(post, TD);
  await Members.rejectKeyRow(envOf(post), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: '2026-12-06T10:00:00.000Z', expectedRevisions: {[TD]: rev(post, TD)}, at: AT});
  const row = () => sql(post, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0];
  assert.deepEqual(row(), {trusted: 0, conflicting: 1});
  await write(post, {personId: TD, expectedRevision: rev(post, TD), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: '2026-12-01T10:00:00.000Z'}]}]});
  assert.deepEqual(row(), {trusted: 0, conflicting: 1}, 'the old trusted observation does not restore trust');
  // (i) the caller guards apply to a rejection, on first application and on replay
  const guarded = world();
  await seed(guarded, [TA, TD]);
  await addBridge(guarded, TA);
  await addBridge(guarded, TD);
  const bad = [{sql: '1=0', params: []}];
  const qin = {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: '2026-12-06T10:00:00.000Z', expectedRevisions: {[TD]: 2}, at: AT};
  assert.equal(await code(Members.rejectKeyRow(envOf(guarded), {...qin, guards: bad})), 'film_person_precondition');
  assert.equal(count(guarded, 'person_record_external_id', 'conflicting=1'), 0);
  await Members.rejectKeyRow(envOf(guarded), qin);
  assert.equal(await code(Members.rejectKeyRow(envOf(guarded), {...qin, guards: bad})), 'film_person_precondition', 'a stale guard on a rejection replay');
}

// 3.12 third review (PR #1242): a consistent neighbourhood, candidate-derived (not link-derived) outside evidence, the evidence digest of the ledger
{
  const C = 'person:tmdb_actor/191', D = 'person:tmdb_actor/192';
  const actor = (id, key, name) => ({recordId: id, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: key, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: name, source: 'tmdb', type: 'credit', observedAt: AT}], credits: [{filmId: 'film:tmdb:1', role: 'actor', source: 'tmdb', sourceOrdinal: 0, observedAt: AT}]});
  const outsider = async (file, id, key, name) => write(file, {personId: id, expectedRevision: 0, records: [actor(id, key, name)]});
  // (a) the baseline: a distinct-name outside credit does not make the co-credit ambiguous
  const base = world();
  await seed(base, [TA, LA]);
  await outsider(base, C, '191', 'Other Name');
  assert.equal((await merge(base, [TA, LA], {basis: 'co_credit'})).survivor, TA);
  // (b) an actual S1 write that makes the outside credit competing, injected at each point of the read: the merge is refused and nothing is written.
  const attempt = async hook => {
    const file = world();
    await seed(file, [TA, LA]);
    await outsider(file, C, '191', 'Other Name');
    let fired = false;
    const inject = async () => { if (fired) return; fired = true; await write(file, {personId: C, expectedRevision: rev(file, C), records: [{recordId: C, source: 'tmdb', aliases: [{value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT}]}]}); };
    const env = {DB: d1Standin(file, hook(inject))};
    const result = await code(Members.mergePersons(env, {mergeId: 'consistent', personIds: [TA, LA], expectedRevisions: revisions(file, [TA, LA]), basis: 'co_credit', at: AT}));
    assert.ok(fired, 'the S1 write ran');
    assert.ok(result === 'person_merge_unproven' || result === 'film_person_precondition', 'refused: ' + result);
    assert.equal(count(file, 'person_merge'), 0);
    assert.deepEqual(members(file, LA), [LA]);
  };
  await attempt(inject => ({onQuery: async text => { if (/FROM person_record_alias WHERE record_id IN/.test(text)) await inject(); }}));
  await attempt(inject => ({onQuery: async text => { if (/SELECT v\.value AS id, COALESCE\(\(SELECT revision FROM canonical_revision WHERE kind='person'.*person:tmdb_actor\/191/.test(text)) await inject(); }}));
  await attempt(inject => ({onBatch: async statements => { if (statements.some(item => /INSERT INTO person_merge /.test(item.text))) await inject(); }}));
  // (c) split: a separated SINGLETON whose trusted key is also held by an outside Person is joined by the full resolver; no fresh Person is minted
  const single = world();
  await seed(single, [TA, TD]);
  await write(single, {personId: TA, expectedRevision: rev(single, TA), records: [actor(C, '191', 'Another Person')]});
  assert.equal(await code(Members.splitPerson(envOf(single), {splitId: 's:single', personId: TA, expectedRevision: rev(single, TA), separate: [TA], at: AT})), 'person_split_unproven', 'an outside Person with the same trusted key is joined');
  assert.equal(count(single, 'person_merge'), 0);
  assert.deepEqual(members(single, TA), [C, TA].sort());
  // (d) split: a competing outside credit of the same Film, role and name makes the co-credit between the separated records ambiguous: they are NOT linked and stay separate Persons
  const negative = world();
  await seed(negative, [TA, LA]);
  await merge(negative, [TA, LA], {basis: 'co_credit', mergeId: 'm:neg'});
  await outsider(negative, D, '192', 'Clint Eastwood');
  await write(negative, {personId: TA, expectedRevision: rev(negative, TA), records: [actor(C, '191', 'Another Person')]});
  const apart = await Members.splitPerson(envOf(negative), {splitId: 's:neg', personId: TA, expectedRevision: rev(negative, TA), separate: [LA, TA], at: AT});
  assert.equal(apart.created.length, 2, 'an unproven co-credit link stays separate');
  // (e) the ledger keeps the digest of the actual EVIDENCE: the same command decided on different facts has a different digest
  const digest = file => sql(file, 'SELECT evidence_digest d FROM person_merge ORDER BY seq').map(row => row.d);
  const plain1 = world();
  await seed(plain1, [TA, TD]);
  await merge(plain1, [TA, TD], {mergeId: 'same-id'});
  const richer = world();
  await seed(richer, [TA, TD]);
  const wikidata = id => ({recordId: id, source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q1', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]});
  await write(richer, {personId: TA, expectedRevision: rev(richer, TA), records: [wikidata(TA)]});
  await write(richer, {personId: TD, expectedRevision: rev(richer, TD), records: [wikidata(TD)]});
  await merge(richer, [TA, TD], {mergeId: 'same-id'});
  assert.match(digest(plain1)[0], /^[0-9a-f]{64}$/);
  assert.notEqual(digest(plain1)[0], digest(richer)[0], 'the digest covers the evidence, not only the command');
  assert.equal(await code(Members.mergePersons(envOf(plain1), {mergeId: 'same-id', personIds: [TA, TD], expectedRevisions: {}, basis: 'same_key', at: AT})), null, 'a replay is still keyed by the stable command');
}

// 3.13 the neighbourhood proof covers ALL slots, every candidate Film and the exact holder set
{
  const C = 'person:tmdb_actor/191', E = 'person:tmdb_actor/192';
  const named = (id, key, credits) => ({recordId: id, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: key, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT}], credits: credits.map((film, index) => ({filmId: film, role: 'director', source: 'tmdb', sourceOrdinal: index, observedAt: AT}))});
  const verifyFilm2 = file => exec(file, "UPDATE film SET canonical_identity='tmdb:2' WHERE id='film:tmdb:2';");
  const second = file => write(file, {personId: LD, expectedRevision: rev(file, LD), records: [{recordId: LD, source: 'letterboxd', credits: [{filmId: 'film:tmdb:2', role: 'director', source: 'letterboxd', sourceOrdinal: 1, observedAt: AT}]}]});
  const ready = async withOutsider => {
    const file = world();
    verifyFilm2(file);
    await seed(file, [LD, TD]);
    await second(file);
    if (withOutsider) await write(file, {personId: C, expectedRevision: 0, records: [named(C, '191', ['film:tmdb:2'])]});
    return file;
  };
  const coCredit = (file, ids = [LD, TD], env = envOf(file)) => Members.mergePersons(env, {mergeId: 'm:co', personIds: ids, expectedRevisions: revisions(file, ids), basis: 'co_credit', at: AT});
  // (a) LD and TD share Film 1; LD also holds a slot in Film 2 where an outside record C competes. The partners rule runs over ALL slots: LD has two partners, nothing is merged. Baseline without C merges.
  const base = await ready(false);
  assert.equal(await code(coCredit(base)), null, 'baseline: one partner across every slot');
  const refused = await ready(true);
  assert.equal(await code(coCredit(refused)), 'person_merge_unproven');
  assert.equal(count(refused, 'person_merge'), 0);
  assert.deepEqual(members(refused, TD), [TD]);
  // (b) the verified state of a candidate Film (also one no accepted link names) is fenced: a Film that becomes verified between the read and the commit fails the batch.
  const flip = await ready(false);
  exec(flip, "UPDATE film SET canonical_identity=NULL WHERE id='film:tmdb:2';");
  const late = {DB: d1Standin(flip, {onBatch: async statements => { if (!late.done && statements.some(item => /INSERT INTO person_merge /.test(item.text))) { late.done = true; exec(flip, "UPDATE film SET canonical_identity='tmdb:2' WHERE id='film:tmdb:2';"); } }})};
  assert.equal(await code(coCredit(flip, [LD, TD], late)), 'film_person_precondition');
  assert.equal(count(flip, 'person_merge'), 0);
  // (c) a LEGAL membership move of an outside holder between the read and the commit (same cardinality) is refused: the exact holder tuples and revisions are fenced.
  // C's record is merged into another Person (same cardinality of holder rows, a different holder tuple) after the holders were read.
  const holder = await ready(false);
  await write(holder, {personId: C, expectedRevision: 0, records: [named(C, '191', ['film:tmdb:2'])]});
  await write(holder, {personId: TA, expectedRevision: 0, records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '191', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  let moved = false;
  const racing = {DB: d1Standin(holder, {onQuery: async text => { if (!moved && /SELECT v\.value AS id, COALESCE\(\(SELECT revision FROM canonical_revision WHERE kind='person'.*person:tmdb_actor\/191/.test(text)) { moved = true; await Members.mergePersons(envOf(holder), {mergeId: 'm:tc', personIds: [TA, C], expectedRevisions: revisions(holder, [TA, C]), basis: 'same_key', at: AT}); } }})};
  const outcome = await code(coCredit(holder, [LD, TD], racing));
  assert.ok(moved && (outcome === 'person_merge_unproven' || outcome === 'film_person_precondition'), 'refused: ' + outcome);
  assert.equal(count(holder, 'person_merge', "merge_id='m:co'"), 0);
  // (d) split: the co-credit neighbour of a separated native pair joins it, so the split is unproven. The separated set is the closed native pair TA+TD (ADR 0242); LA stays.
  const split = world();
  const ZED = 'person:director/zed';
  exec(split, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${ZED}','director/zed',1,'${AT}');`);
  await seed(split, [TA, TD, LA, ZED]);
  await addBridge(split, TA);
  await addBridge(split, LA);
  await merge(split, [TA, TD, LA], {mergeId: 'm:13bridge', basis: 'external_bridge'}); // the native pair is complete in the set (an outside native holder would be a join)
  assert.equal(await code(Members.splitPerson(envOf(split), {splitId: 's:13', personId: TA, expectedRevision: rev(split, TA), separate: [TA, TD], at: AT})), 'person_split_unproven', 'ZED is credited with TD in the same Film and role under the same name');
  assert.equal(count(split, 'person_merge', "merge_id='s:13'"), 0);
  assert.equal(await code(Members.splitPerson(envOf(split), {splitId: 's:13b', personId: TA, expectedRevision: rev(split, TA), separate: [TD], at: AT})), 'person_split_native_key', 'and a native pair is never separated');
  // (e) the holder lookups are index-driven: no scan of the credit or key tables.
  for (const [table, join] of [['person_record_external_id', "json_each('[[\"tmdb_person\",\"190\"]]') j JOIN person_record_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]')"], ['film_person_credit_record', "json_each('[[\"film:tmdb:1\",\"director\"]]') j JOIN film_person_credit_record c ON c.film_id=json_extract(j.value,'$[0]') AND c.role=json_extract(j.value,'$[1]')"]]) {
    const plan = sqliteSync([base], {input: 'EXPLAIN QUERY PLAN SELECT 1 FROM ' + join + ';', encoding: 'utf8'}).stdout.replace(/\n/g, ' | ');
    assert.ok(!new RegExp('SCAN ' + table + '(?! USING)').test(plan) && /USING (COVERING )?INDEX/.test(plan), table + ' is read by index: ' + plan);
  }
}

// 3.13 review of PR #1254 (ADR 0242, S1b): native identity is a function of the RECORD, in both arrival orders and both modes; a rejection or merge never loses a native claim or stores another Person's revision
{
  const B = 'person:tmdb_actor/191';
  const claims = file => sql(file, 'SELECT scheme,value,person_id,revision FROM person_key_claim ORDER BY scheme,value');
  const bridge190 = (extra = {}) => ({scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT, ...extra});
  const alias = {value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT};
  const admitA = (file, extra = {}) => write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', aliases: [alias], credits: [{filmId: 'film:tmdb:1', role: 'actor', source: 'tmdb', sourceOrdinal: 0, observedAt: AT}], ...extra}]});
  const bridgeB = (file, extra = {}) => write(file, {personId: B, expectedRevision: rev(file, B), records: [{recordId: B, source: 'tmdb', externalIds: [bridge190(extra)]}]});
  for (const enforce of [false, true]) {
    const mode = enforce ? 'canonical' : 'legacy';
    // (a) a native record admitted with NO explicit evidence row (alias and credit only) is still the holder of its native key; a later trusted bridge to it never takes the claim
    const file = world({enforce});
    await admitA(file);
    assert.equal(count(file, 'person_record_external_id'), 0, 'no explicit evidence row exists');
    assert.deepEqual(claims(file), [{scheme: 'tmdb_person', value: '190', person_id: TA, revision: 1}], mode + ': the native holder is derived from the record id');
    await bridgeB(file);
    assert.deepEqual(claims(file).map(row => [row.scheme, row.value, row.person_id]), [['tmdb_person', '190', TA], ['tmdb_person', '191', B]], mode + ': a trusted bridge on B does not take 190; B holds its own native key without a row');
    assert.equal(count(file, 'person_record_external_id', "record_id='" + B + "' AND value='190'"), 1, 'raw bridge evidence is kept');
    // (b) bridge-first arrival: B asserts 190 before A exists, then A (native, no row) arrives: native first, the mapping moves to A and B keeps its evidence
    const first = world({enforce});
    await bridgeB(first);
    assert.deepEqual(claims(first).map(row => [row.value, row.person_id]), [['190', B], ['191', B]], mode + ': before A exists a bridge-only key maps to its one holder');
    await admitA(first);
    assert.deepEqual(claims(first).map(row => [row.value, row.person_id]), [['190', TA], ['191', B]], mode + ': A arrives later and the native key is A\'s at once');
    assert.equal(count(first, 'person_record_external_id', "record_id='" + B + "' AND value='190'"), 1, 'B keeps its raw bridge row');
    assert.equal(await code(merge(first, [TA, B])), 'person_merge_unproven', 'two distinct native TMDB ids are never unioned');
  }
  // (b2) one supported multi-record batch, canonical mode, both array orders: B holds a bridge-only claim for 190; A is admitted with its native record AND a second record carrying a trusted bridge to 190. The native key goes to A atomically and both assertions are kept.
  for (const order of [['native', 'bridge'], ['bridge', 'native']]) {
    const file = world({enforce: true});
    await bridgeB(file);
    assert.deepEqual(claims(file).find(row => row.value === '190').person_id, B);
    const recs = {
      native: {recordId: TA, source: 'tmdb', aliases: [alias]},
      bridge: {recordId: LA, source: 'letterboxd', externalIds: [bridge190({source: 'letterboxd'})], aliases: [alias]}
    };
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: order.map(k => recs[k])});
    assert.equal(claims(file).find(row => row.value === '190').person_id, TA, order.join('+') + ': the native holder gets the key in one atomic batch');
    assert.equal(count(file, 'person_record_external_id', "record_id='" + LA + "' AND value='190'"), 1, 'the bridge assertion of the batch is kept');
    assert.equal(count(file, 'person_record_external_id', "record_id='" + B + "' AND value='190'"), 1, 'and so is B\'s');
    assert.deepEqual(members(file, TA), [LA, TA].sort());
  }
  // (c) the genuine duplicate native owner is refused in canonical mode only: a second record of the claimed native key cannot become another Person
  const dup = world({enforce: true});
  await admitA(dup);
  const rows = count(dup, 'person_record');
  assert.equal(await code(write(dup, {personId: TD, expectedRevision: 0, records: [{recordId: TD, source: 'tmdb', aliases: [alias]}]})), 'person_key_claim_conflict');
  assert.equal(count(dup, 'person_record'), rows, 'nothing of the refused batch is written');
  const legacy = world();
  await admitA(legacy);
  await write(legacy, {personId: TD, expectedRevision: 0, records: [{recordId: TD, source: 'tmdb', aliases: [alias]}]});
  assert.deepEqual(claims(legacy), [], 'legacy admits the duplicate (inert); two native holders of one key have no claim (the S2b resolver decides them)');
  // (d) rejecting B\'s wrong bridge row through the PUBLIC membership command leaves A's native claim (and its revision) alone, on the first call and on a replay
  const rej = world({enforce: true});
  await admitA(rej);
  await admitA(rej);
  await bridgeB(rej);
  const before = claims(rej).find(row => row.value === '190');
  assert.deepEqual([before.person_id, before.revision], [TA, 1]);
  const reject = () => Members.rejectKeyRow(envOf(rej), {scheme: 'tmdb_person', value: '190', recordId: B, source: 'owner', observedAt: AT, expectedRevisions: {[B]: rev(rej, B)}, at: AT});
  assert.equal((await reject()).already, false);
  assert.deepEqual(claims(rej).find(row => row.value === '190'), before, 'A\'s claim is untouched by the rejection of B\'s row');
  assert.deepEqual(sql(rej, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${B}' AND value='190'`), [{trusted: 0, conflicting: 1}]);
  assert.equal((await reject()).already, true);
  assert.deepEqual(claims(rej).find(row => row.value === '190'), before, 'and a replay leaves the mapping present');
  // (e) revisions: a new claim stores its HOLDER's revision after the batch, and a merge that involves a bridge holder re-derives an outside native holder's claim with that holder's own revision
  const rv = world();
  await admitA(rv);
  await admitA(rv);
  await admitA(rv, {aliases: [{...alias, value: 'Clint E.'}]});
  assert.equal(rev(rv, TA), 2, 'the identical second write was a replay');
  assert.equal(claims(rv).find(row => row.value === '190').revision, 1, 'the claim keeps the revision its holder had when it was claimed');
  await seed(rv, [LA, B]);
  await addBridge(rv, B);
  await addBridge(rv, LA);
  const outside = claims(rv).find(row => row.value === '190');
  assert.deepEqual([outside.person_id, outside.revision], [TA, 1]);
  await merge(rv, [B, LA], {basis: 'external_bridge'});
  const survivor = members(rv, B).length ? B : LA;
  const merged = claims(rv).find(row => row.scheme === 'imdb_nm');
  assert.equal(merged.person_id, survivor);
  assert.equal(merged.revision, rev(rv, survivor), 'a new claim stores its holder\'s revision after the batch');
  await write(rv, {personId: survivor, expectedRevision: rev(rv, survivor), records: [{recordId: B, source: 'tmdb', externalIds: [bridge190()]}]});
  const after = claims(rv).find(row => row.value === '190');
  assert.deepEqual([after.person_id, after.revision], [TA, 1], 'the outside native holder keeps its claim and its own revision, not the survivor\'s');
  assert.equal(rev(rv, TA), 2, 'the outside holder was not bumped');
  assert.notEqual(rev(rv, survivor), rev(rv, TA), 'unequal revisions');
}

// 3.12 authenticated owner commands (AIR-756 slice 4): reject / reverse / detach are bound to a decision the owner-review authority STORED; the caller names only its ID
{
  const T = '2026-12-06T09:00:00.000Z', TR = '2026-12-07T09:00:00.000Z';
  const base = {personId: TA, revision: 'now'};
  const reject = {id: 'd-reject', action: 'reject', ...base, scheme: 'imdb_nm', value: IMDB, recordId: TD, at: T};
  const reverse = {id: 'd-reverse', action: 'reverse', personId: TA, revision: 'next', scheme: 'imdb_nm', value: IMDB, recordId: TD, at: TR};
  // The decisions are stored AFTER the world exists, with the Person revision the owner saw ('now').
  const fixture = async (decisions, {generation = 5, extra = [], held = false} = {}) => {
    const file = world({enforce: true});
    await seed(file, [TA]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
    exec(file, `UPDATE owner_review_authority SET mode='d1',generation=${generation},writes='open' WHERE id=1;`);
    const seen = Array.isArray(decisions) ? decisions.map(item => item && item.revision === 'now' ? {...item, revision: rev(file, TA)} : item && item.revision === 'next' ? {...item, revision: rev(file, TA) + 1} : item) : decisions;
    const payload = JSON.stringify({decisions: seen}).replace(/'/g, "''");
    exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${TD}','${payload}',NULL,'${held ? 'held' : 'unlinked'}',${generation});`);
    for (const [key, body, g = generation] of extra) exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${key}','${JSON.stringify(body).replace(/'/g, "''")}',NULL,'unlinked',${g});`);
    return file;
  };
  const dumpAll = file => JSON.stringify([evidenceDump(file), count(file, 'person_merge'), count(file, 'person_key_claim'), rev(file, TA)]);
  const row = file => sql(file, `SELECT trusted,conflicting,provenance_json FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0];
  const cmd = (file, fn, ownerDecision, extra = {}) => Members[fn](envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, ownerDecision, at: AT, ...extra});
  // 1. a decision that is not stored, or is about another action or row, proves nothing; a caller cannot reshape a stored one
  {
    const file = await fixture([reject, reverse]);
    const frozen = dumpAll(file);
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'nope')), 'person_owner_decision_unproven');
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reverse')), 'person_owner_decision_unproven', 'a reversal decision does not reject');
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject', {recordId: TA, scheme: 'tmdb_person', value: '190'})), 'person_native_key_fixed');
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject', {value: 'nm0000999'})), 'person_owner_decision_unproven', 'another row');
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject', {source: 'owner', observedAt: AT})), 'film_person_invalid', 'a caller never supplies the decision time or source');
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject', {expectedRevisions: {[TA]: rev(file, TA)}})), 'film_person_invalid', 'a caller never supplies the authorizing revision');
    assert.equal(dumpAll(file), frozen);
    // 2. the stored decision rejects: the event carries the owner provenance and the stored decision time, the replay is a no-op, a receipt on a replay is consumed
    const done = await cmd(file, 'rejectKeyRow', 'd-reject');
    assert.equal(done.already, false);
    const events = JSON.parse(row(file).provenance_json).events;
    assert.deepEqual([events.at(-1).type, events.at(-1).obtained, events.at(-1).observedAt, events.at(-1).provenance], ['conflict', 'owner', T, {ownerDecision: 'd-reject'}]);
    assert.equal((await cmd(file, 'rejectKeyRow', 'd-reject')).already, true);
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject', {receiptMark: {}})), 'person_decision_consumed');
    // 3. the reversal decision restores the last legitimate trust; the reject decision cannot reverse
    assert.equal(await code(cmd(file, 'reverseKeyRowRejection', 'd-reject')), 'person_owner_decision_unproven');
    const back = await cmd(file, 'reverseKeyRowRejection', 'd-reverse');
    assert.deepEqual([back.already, back.restoredTrust, row(file).conflicting], [false, 1, 0]);
    assert.equal(JSON.parse(row(file).provenance_json).events.at(-1).observedAt, TR);
    assert.equal((await cmd(file, 'reverseKeyRowRejection', 'd-reverse')).already, true);
  }
  // 4. damaged or unavailable authority fails closed; held rows prove nothing; a duplicated id is a damaged snapshot
  for (const [name, make] of [
    ['held row', () => fixture([reject], {held: true})],
    ['stale row generation', () => fixture([reject], {extra: [[LA, {}, 4]]})],
    ['duplicate id', () => fixture([reject], {extra: [[LA, {decisions: [{...reject, recordId: LA}]}]]})],
    ['malformed decision', () => fixture([{...reject, action: 'delete'}])],
    ['decisions not a list', async () => fixture('x')],
  ]) {
    const file = await make();
    const frozen = dumpAll(file);
    const failure = await code(cmd(file, 'rejectKeyRow', 'd-reject'));
    assert.ok(['person_owner_decision_unproven', 'person_owner_authority_unavailable'].includes(failure), name + ': ' + failure);
    assert.equal(dumpAll(file), frozen, name);
  }
  // 5. race: the owner commit replaces the rows after the read: the batch pin refuses, nothing is written
  {
    const file = await fixture([reject]);
    let moved = false;
    const raced = {DB: d1Standin(file, {onBatch: async () => { if (moved) return; moved = true; exec(file, "UPDATE owner_review_authority SET generation=6 WHERE id=1; UPDATE owner_review_entry SET generation=6;"); }})};
    const frozen = dumpAll(file);
    assert.notEqual(await code(Members.rejectKeyRow(raced, {scheme: 'imdb_nm', value: IMDB, recordId: TD, ownerDecision: 'd-reject', at: AT})), undefined);
    assert.equal(moved, true);
    assert.equal(dumpAll(file), frozen, 'the owner revoked the decision between the read and the batch: nothing written');
  }
  // 6. the legacy caller path is recorded as `caller`, never as an owner decision
  {
    const file = await fixture([]);
    await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
    assert.equal(JSON.parse(row(file).provenance_json).events.at(-1).obtained, 'caller');
  }
  // 8. staleness: the decision authorizes the Person revision the owner saw; a current caller revision cannot refresh it
  {
    const file = await fixture([reject, reverse]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: LA, source: 'tmdb', externalIds: []}]});
    const frozen = dumpAll(file);
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject')), 'film_person_revision_conflict', 'the Person moved after the owner decided');
    assert.equal(dumpAll(file), frozen);
  }
  // 8b. a decision about another holder does not authorize a row held by this Person
  {
    const file = await fixture([{...reject, personId: LA}]);
    const frozen = dumpAll(file);
    assert.equal(await code(cmd(file, 'rejectKeyRow', 'd-reject')), 'film_person_revision_conflict');
    assert.equal(dumpAll(file), frozen);
  }
  // 9. the reversal is bound to the rejection the owner saw: the revision after that rejection
  {
    const file = await fixture([reject, reverse]);
    await cmd(file, 'rejectKeyRow', 'd-reject');
    // a second rejection event by another owner decision bumps the Person: the stored reversal no longer authorizes what the owner saw
    exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA}';`);
    assert.equal(await code(cmd(file, 'reverseKeyRowRejection', 'd-reverse')), 'film_person_revision_conflict');
  }
  // 10. detach: the stored decision is the stable split identity and the authorized holder and revision
  {
    const file = world();
    await seed(file, [LA, TA]);
    await merge(file, [TA, LA], {basis: 'co_credit'});
    exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
    exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${LA}','${JSON.stringify({decisions: [{id: 'd-detach', action: 'detach', at: T, personId: TA, revision: rev(file, TA), recordIds: [LA]}]})}',NULL,'unlinked',5);`);
    const split = (extra = {}) => Members.splitPerson(envOf(file), {separate: [LA], ownerDecision: 'd-detach', at: AT, ...extra});
    assert.equal(await code(split({ownerDecision: 'nope'})), 'person_owner_decision_unproven');
    assert.equal(await code(split({splitId: 's:mine'})), 'film_person_invalid', 'the caller supplies no split identity');
    assert.equal(await code(split({personId: TA})), 'film_person_invalid');
    assert.equal(await code(split({expectedRevision: rev(file, TA)})), 'film_person_invalid');
    assert.equal(await code(split({separate: [TA, LA]})), 'person_owner_decision_unproven', 'another record set than the decided one');
    const done = await split();
    assert.deepEqual([done.already, done.splitId], [false, 'owner:d-detach']);
    assert.equal((await split()).already, true, 'stable replay');
    assert.equal(await code(split({receiptMark: {}})), 'person_decision_consumed');
  }
  // 7. registration conflicts are refused, not resolved
  {
    const {ownerDecisionConflicts} = await import('../src/canonical-person-owner.js');
    const plainD = item => ({...item, revision: 3});
    assert.deepEqual(ownerDecisionConflicts({decisions: [plainD(reject), plainD(reverse), {...plainD(reject), id: 'again'}]}), [], 'a later correction after a reversal is legitimate');
    assert.deepEqual(ownerDecisionConflicts({decisions: [plainD(reject), plainD(reject)]}).map(item => item[0]), ['duplicate_id']);
    assert.deepEqual(ownerDecisionConflicts({roleLinks: [{id: TA}], decisions: [{id: 'x', action: 'detach', at: T, personId: TA, revision: 1, recordIds: [TA]}]}).map(item => item[0]), ['detach_of_same']);
  }
}

// 3.13 registration validation of an owner decision (AIR-756 slice 5a): the editor core checks the REAL stored state; read-only
{
  const Reg = await import('../src/canonical-person-owner-registration.js');
  const T = '2026-12-07T09:00:00.000Z';
  const world13 = async () => {
    const file = world({enforce: true});
    await seed(file, [TA]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
    exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
    return file;
  };
  const check = (file, decision, entry) => Reg.validateOwnerRegistration(envOf(file), {decision, entry});
  const dec = (file, extra = {}) => ({id: 'r1', action: 'reject', personId: TA, revision: rev(file, TA), scheme: 'imdb_nm', value: IMDB, recordId: TD, at: T, ...extra});
  const file = await world13();
  const frozen = JSON.stringify([count(file, 'person_merge'), rev(file, TA), sql(file, 'SELECT COUNT(*) n FROM owner_review_entry')]);
  assert.deepEqual(plain(await check(file, dec(file))), {ok: true, already: false, decision: dec(file)});
  // refusals: malformed, stale revision, other holder, native row, nothing to reverse, a detach that separates everything
  assert.equal(await code(check(file, dec(file, {id: 'bad id'}))), 'person_owner_decision_invalid');
  assert.equal(await code(check(file, {...dec(file), action: 'x'})), 'person_owner_decision_invalid');
  assert.equal(await code(check(file, dec(file, {revision: rev(file, TA) + 1}))), 'person_owner_decision_stale');
  assert.equal(await code(check(file, dec(file, {personId: LA}))), 'person_owner_decision_stale');
  assert.equal(await code(check(file, dec(file, {recordId: TA, scheme: 'tmdb_person', value: '190'}))), 'person_native_key_fixed');
  assert.equal(await code(check(file, dec(file, {action: 'reverse'}))), 'person_owner_decision_state', 'no active rejection to reverse');
  assert.equal(await code(check(file, dec(file, {value: 'nm0000999'}))), 'person_owner_decision_state', 'no such row');
  assert.equal(await code(check(file, {id: 'd1', action: 'detach', personId: TA, revision: rev(file, TA), at: T, recordIds: [TA, TD]})), 'person_owner_decision_state', 'nothing would remain');
  assert.equal(await code(check(file, {id: 'd1', action: 'detach', personId: TA, revision: rev(file, TA), at: T, recordIds: [LA]})), 'person_owner_decision_state', 'a record the Person does not hold');
  assert.equal((await check(file, {id: 'd1', action: 'detach', personId: TA, revision: rev(file, TA), at: T, recordIds: [TD]})).ok, true);
  assert.equal(await code(check(file, {id: 'd2', action: 'detach', personId: TA, revision: rev(file, TA), at: T, recordIds: [TD]}, {roleLinks: [{id: TD}]})), 'person_owner_decision_conflict');
  assert.equal(JSON.stringify([count(file, 'person_merge'), rev(file, TA), sql(file, 'SELECT COUNT(*) n FROM owner_review_entry')]), frozen, 'registration check writes nothing');
  // after the rejection (the owner saw the new revision) the reversal is valid and a second rejection is not
  await Members.rejectKeyRow(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordId: TD, source: 'owner', observedAt: T, expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
  assert.equal((await check(file, dec(file, {id: 'r2', action: 'reverse'}))).ok, true);
  assert.equal(await code(check(file, dec(file, {id: 'r3'}))), 'person_owner_decision_state', 'already rejected');
  // a stored decision: same content is already, other content under the same id is refused
  const stored = dec(file, {id: 'r2', action: 'reverse'});
  exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${TD}','${JSON.stringify({decisions: [stored]})}',NULL,'unlinked',5);`);
  assert.deepEqual(plain(await check(file, stored)), {ok: true, already: true, decision: stored});
  assert.equal(await code(check(file, {...stored, at: '2026-12-08T09:00:00.000Z'})), 'person_owner_decision_id_reused');
  exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
  assert.equal(await code(check(file, dec(file, {id: 'r9', action: 'reverse'}))), 'person_owner_authority_unavailable');
}

// 3.14 the receipt adapter of the authenticated owner commands (AIR-756 slice 6): one atomic receipted batch per stored decision; replay, settlement, forgery and refusals end to end
{
  const Cmd = await import('../src/canonical-person-owner-commands.js');
  const Receipts = await import('../src/canonical-receipts.js');
  const T = '2026-12-07T09:00:00.000Z';
  const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
  const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:01.000Z');";
  const fixture = async decisions => {
    const file = world({enforce: true});
    exec(file, BASELINE);
    await seed(file, [TA]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}, {recordId: LA, source: 'tmdb', externalIds: []}]});
    exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
    const seen = decisions.map(item => ({...item, revision: item.revision === 'now' ? rev(file, TA) : item.revision === 'next' ? rev(file, TA) + 1 : item.revision}));
    exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${TD}','${JSON.stringify({decisions: seen}).replace(/'/g, "''")}',NULL,'unlinked',5);`);
    return file;
  };
  const reject = {id: 'c-reject', action: 'reject', personId: TA, revision: 'now', scheme: 'imdb_nm', value: IMDB, recordId: TD, at: T};
  const detach = {id: 'c-detach', action: 'detach', personId: TA, revision: 'now', recordIds: [LA], at: T};
  const receipts = file => sql(file, 'SELECT operation,origin,target_id,state,planned_revision,applied_revision,attempts,error_class FROM canonical_write_receipt ORDER BY request_id');
  const run = (file, id, extra = {}) => Cmd.applyOwnerCommand(envOf(file), {origin: 'owner_editor', decisionId: id, now: AT, ...extra});
  // 1. reject: one atomic receipted batch, the receipt is applied in the same batch as the mutation and carries the captured revision
  {
    const file = await fixture([reject, detach]);
    const before = rev(file, TA);
    const out = await run(file, 'c-reject');
    assert.equal(out.state, 'applied');
    assert.deepEqual(plain(receipts(file)), [{operation: 'person_owner_command', origin: 'owner_editor', target_id: TA, state: 'applied', planned_revision: before, applied_revision: before + 1, attempts: 1, error_class: null}]);
    assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
    // replay: the effect exists, no second receipt, no second batch
    assert.equal((await run(file, 'c-reject')).state, 'noop');
    assert.equal(receipts(file).length, 1);
    assert.equal(rev(file, TA), before + 1);
    // 2. a stale captured revision: the writer's own fence refuses, nothing is written and no receipt claims otherwise
    const stale = await run(file, 'c-detach').then(item => item, error => ({error: error.code}));
    assert.deepEqual(plain(stale), {error: 'film_person_revision_conflict'});
    assert.deepEqual(receipts(file).map(item => [item.state, item.error_class, item.planned_revision]).sort(), [['applied', null, before], ['failed', 'film_person_revision_conflict', before]], 'the refused command is a failed receipt planned against the CAPTURED revision, known not applied');
    assert.equal(sql(file, `SELECT COUNT(*) n FROM person_merge WHERE merge_id='owner:c-detach'`)[0].n, 0);
  }
  // 3. unknown decision, forged id and a held gate
  {
    const file = await fixture([reject]);
    assert.equal(await code(run(file, 'nope')), 'person_owner_decision_unproven');
    assert.equal(receipts(file).length, 0);
    exec(file, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
    assert.equal(await code(run(file, 'c-reject')), 'film_person_held', 'a held gate defers, it never falls back');
    assert.equal(receipts(file).length, 0);
  }
  // 4. detach: the stable split identity and the settled receipt
  {
    const file = await fixture([detach]);
    const out = await run(file, 'c-detach');
    assert.equal(out.state, 'applied');
    assert.equal(sql(file, `SELECT COUNT(*) n FROM person_merge WHERE merge_id='owner:c-detach' AND kind='split'`)[0].n, 1);
    assert.equal((await run(file, 'c-detach')).state, 'noop');
  }
  // 5. settlement: a lost mark leaves a pending receipt; reconciliation without evidence never applies it (needs review), an edited decision is abandoned as a moved source
  {
    const file = await fixture([reject]);
    const plan = await Cmd.planOwnerCommand(envOf(file), 'c-reject');
    const digest = await Cmd.decisionDigest(plan.decision);
    const requestId = await Receipts.requestIdOf({origin: 'owner_editor', operation: 'person_owner_command', source: {event: 'owner:c-reject', target: {kind: 'person', id: TA}, digest}});
    const ops = Receipts.operationRegistry([Cmd.ownerCommandOperation({replan: async () => 'c-reject'})]);
    // the receipt is reserved (pending) and the batch never ran
    await Receipts.receiptedWrite(envOf(file), {requestId, operation: 'person_owner_command', origin: 'owner_editor', target: {kind: 'person', id: TA}, expectedRevision: plan.decision.revision, digest, now: () => AT}, {atomic: true, readback: ops.get('person_owner_command').readback, revalidate: ops.get('person_owner_command').revalidate, run: async () => { throw Object.assign(new Error('lost'), {code: 'film_person_unavailable'}); }}).catch(() => null);
    assert.ok(receipts(file).length === 1 && receipts(file)[0].state !== 'applied', JSON.stringify(receipts(file)));
    // the same request id replays the same stored decision and lands it
    const outcome = await Receipts.reconcileReceipts(envOf(file), {operations: ops, now: () => '2026-12-05T10:10:00.000Z', settle: true});
    assert.equal(outcome.replayed.length, 1);
    assert.deepEqual(plain(receipts(file)).map(item => [item.state, item.planned_revision, item.applied_revision, item.attempts]), [['applied', 2, 3, 2]], 'the same request id replayed the stored decision and landed it atomically');
    assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
    // the decision is replaced AFTER the plan and BEFORE the writer reads it (the owner-review commit between the two reads): the writer refuses, nothing is written and no receipt is applied for the old digest
    {
      const file = await fixture([reject]);
      const plan = await Cmd.planOwnerCommand(envOf(file), 'c-reject');
      const digest = await Cmd.decisionDigest(plan.decision);
      const requestId = await Receipts.requestIdOf({origin: 'owner_editor', operation: 'person_owner_command', source: {event: 'owner:c-reject', target: {kind: 'person', id: TA}, digest}});
      const spec = Cmd.ownerCommandOperation({replan: async () => 'c-reject'});
      const reserved = await Receipts.receiptedWrite(envOf(file), {requestId, operation: 'person_owner_command', origin: 'owner_editor', target: {kind: 'person', id: TA}, expectedRevision: plan.decision.revision, digest, now: () => AT}, {atomic: true, readback: spec.readback, revalidate: spec.revalidate, run: async ctx => {
        exec(file, `UPDATE owner_review_entry SET payload_json=replace(payload_json,'"at":"${T}"','"at":"2026-12-09T09:00:00.000Z"') WHERE kind='person';`);
        return Cmd.__write(envOf(file), plan.decision, ctx, () => AT);
      }}).then(item => item, error => ({error: error.code}));
      assert.equal(reserved.error, 'film_person_precondition');
      assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 0, 'nothing written for the replaced decision');
      assert.deepEqual(plain(receipts(file)).map(item => [item.state, item.error_class]), [['failed', 'film_person_precondition']], 'no applied receipt for the old digest');
    }
    // a pending receipt of a decision that was EDITED since is a moved source: abandoned, never applied; a Person that moved since the owner decided is stale: abandoned for repair, never refreshed
    for (const [name, mutate, errorClass] of [
      ['edited', file => exec(file, `UPDATE owner_review_entry SET payload_json=replace(payload_json,'"at":"${T}"','"at":"2026-12-09T09:00:00.000Z"') WHERE kind='person';`), 'producer_source_changed'],
      ['moved', file => exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA}';`), 'stale_revision_needs_repair'],
    ]) {
      const file = await fixture([reject]);
      const original = await Cmd.planOwnerCommand(envOf(file), 'c-reject');
      const originalDigest = await Cmd.decisionDigest(original.decision);
      const id = await Receipts.requestIdOf({origin: 'owner_editor', operation: 'person_owner_command', source: {event: 'owner:c-reject', target: {kind: 'person', id: TA}, digest: originalDigest}});
      const spec = Cmd.ownerCommandOperation({replan: async () => 'c-reject'});
      await Receipts.receiptedWrite(envOf(file), {requestId: id, operation: 'person_owner_command', origin: 'owner_editor', target: {kind: 'person', id: TA}, expectedRevision: original.decision.revision, digest: originalDigest, now: () => AT}, {atomic: true, readback: spec.readback, revalidate: spec.revalidate, run: async () => { throw Object.assign(new Error('lost'), {code: 'film_person_unavailable'}); }}).catch(() => null);
      mutate(file);
      await Receipts.reconcileReceipts(envOf(file), {operations: Receipts.operationRegistry([spec]), now: () => '2026-12-05T10:10:00.000Z', settle: true});
      assert.deepEqual(plain(receipts(file)).map(item => [item.state, item.error_class]), [['abandoned', errorClass]], name);
      assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 0, name + ': nothing written');
    }
  }
}

// 3.15 owner decision persistence and the settlement correlation RECONSTRUCTED FROM DURABLE DATA (AIR-756 final slice): no remembered decision id anywhere
{
  const Editor = await import('../src/canonical-person-owner-editor.js');
  const Cmd = await import('../src/canonical-person-owner-commands.js');
  const Receipts = await import('../src/canonical-receipts.js');
  const T = '2026-12-07T09:00:00.000Z';
  const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
  const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');";
  const fixture = async () => {
    const file = world({enforce: true});
    exec(file, BASELINE);
    await seed(file, [TA]);
    await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
    exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
    exec(file, `INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('person','${TD}','{}',NULL,'unlinked',5);`);
    return file;
  };
  const decisionOf = file => ({id: 'e-reject', action: 'reject', personId: TA, revision: rev(file, TA), scheme: 'imdb_nm', value: IMDB, recordId: TD, at: T});
  const stored = file => JSON.parse(sql(file, `SELECT payload_json FROM owner_review_entry WHERE kind='person' AND source_key='${TD}'`)[0].payload_json);
  const receipts = file => sql(file, 'SELECT state,planned_revision,applied_revision FROM canonical_write_receipt ORDER BY request_id');
  const file = await fixture();
  // registration stores the decision through the existing owner-review writer (CAS on the document revision); the same content again is `already`
  const out = await Editor.registerOwnerDecision(envOf(file), {sourceKey: TD, decision: decisionOf(file)});
  assert.deepEqual([out.registered, out.already, out.revision], [true, false, 'd1:6']);
  assert.deepEqual(plain(stored(file).decisions), [decisionOf(file)]);
  assert.equal(sql(file, 'SELECT generation FROM owner_review_authority')[0].generation, 6);
  assert.deepEqual(plain(await Editor.registerOwnerDecision(envOf(file), {sourceKey: TD, decision: decisionOf(file)})), {registered: false, already: true, decision: decisionOf(file)});
  assert.equal(sql(file, 'SELECT generation FROM owner_review_authority')[0].generation, 6, 'a repeat writes nothing');
  // refusals write nothing: unknown entry, a decision about a state that is no longer current, held writes
  assert.equal(await code(Editor.registerOwnerDecision(envOf(file), {sourceKey: 'person:none/1', decision: decisionOf(file)})), 'person_owner_decision_invalid');
  assert.equal(await code(Editor.registerOwnerDecision(envOf(file), {sourceKey: TD, decision: {...decisionOf(file), id: 'e-stale', revision: rev(file, TA) + 5}})), 'person_owner_decision_stale');
  assert.equal(stored(file).decisions.length, 1);
  // settlement after a restart: the receipt is reserved but its batch never ran; a FRESH registry that remembers nothing finds the decision from the durable rows and replays it exactly once
  const plan = await Cmd.planOwnerCommand(envOf(file), 'e-reject');
  const digest = await Cmd.decisionDigest(plan.decision);
  const requestId = await Receipts.requestIdOf({origin: 'owner_editor', operation: 'person_owner_command', source: {event: 'owner:e-reject', target: {kind: 'person', id: TA}, digest}});
  const spec = Cmd.ownerCommandOperation({replan: async () => 'e-reject'});
  await Receipts.receiptedWrite(envOf(file), {requestId, operation: 'person_owner_command', origin: 'owner_editor', target: {kind: 'person', id: TA}, expectedRevision: plan.decision.revision, digest, now: () => AT}, {atomic: true, readback: spec.readback, revalidate: spec.revalidate, run: async () => { throw Object.assign(new Error('lost'), {code: 'film_person_unavailable'}); }}).catch(() => null);
  assert.ok(receipts(file).length === 1 && receipts(file)[0].state !== 'applied');
  const reconciled = await Editor.reconcilePersonReceipts(envOf(file), {origin: 'owner_editor', now: () => '2026-12-05T10:10:00.000Z'});
  assert.equal(reconciled.replayed.length, 1);
  assert.deepEqual(plain(receipts(file)).map(item => item.state), ['applied']);
  assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
  // a receipt whose decision was edited afterwards is never replayed (its request id no longer matches any stored decision)
  {
    const edited = await fixture();
    await Editor.registerOwnerDecision(envOf(edited), {sourceKey: TD, decision: decisionOf(edited)});
    const p = await Cmd.planOwnerCommand(envOf(edited), 'e-reject');
    const d = await Cmd.decisionDigest(p.decision);
    const id = await Receipts.requestIdOf({origin: 'owner_editor', operation: 'person_owner_command', source: {event: 'owner:e-reject', target: {kind: 'person', id: TA}, digest: d}});
    await Receipts.receiptedWrite(envOf(edited), {requestId: id, operation: 'person_owner_command', origin: 'owner_editor', target: {kind: 'person', id: TA}, expectedRevision: p.decision.revision, digest: d, now: () => AT}, {atomic: true, readback: spec.readback, revalidate: spec.revalidate, run: async () => { throw Object.assign(new Error('lost'), {code: 'film_person_unavailable'}); }}).catch(() => null);
    exec(edited, `UPDATE owner_review_entry SET payload_json=replace(payload_json,'"at":"${T}"','"at":"2026-12-09T09:00:00.000Z"') WHERE kind='person';`);
    const out2 = await Editor.reconcilePersonReceipts(envOf(edited), {origin: 'owner_editor', now: () => '2026-12-05T10:10:00.000Z'});
    assert.equal(out2.replayed.length, 0);
    assert.equal(sql(edited, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 0, 'nothing written for an edited decision');
  }
  // the integrated paths (review P1.4): the executor of a registered decision (what the existing owner name-review route calls) and the settlement pass of the Person lane, both under the one owner origin
  {
    const f2 = await fixture();
    await Editor.registerOwnerDecision(envOf(f2), {sourceKey: TD, decision: decisionOf(f2)});
    const applied = await Editor.applyRegisteredDecision(envOf(f2), {decisionId: 'e-reject', now: () => AT});
    assert.equal(applied.state, 'applied');
    assert.equal(sql(f2, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
    assert.equal(sql(f2, 'SELECT origin FROM canonical_write_receipt')[0].origin, Editor.PERSON_OWNER_ORIGIN);
    const f3 = await fixture();
    await Editor.registerOwnerDecision(envOf(f3), {sourceKey: TD, decision: decisionOf(f3)});
    const plan3 = await Cmd.planOwnerCommand(envOf(f3), 'e-reject');
    const digest3 = await Cmd.decisionDigest(plan3.decision);
    const id3 = await Receipts.requestIdOf({origin: Editor.PERSON_OWNER_ORIGIN, operation: 'person_owner_command', source: {event: 'owner:e-reject', target: {kind: 'person', id: TA}, digest: digest3}});
    await Receipts.receiptedWrite(envOf(f3), {requestId: id3, operation: 'person_owner_command', origin: Editor.PERSON_OWNER_ORIGIN, target: {kind: 'person', id: TA}, expectedRevision: plan3.decision.revision, digest: digest3, now: () => AT}, {atomic: true, readback: spec.readback, revalidate: spec.revalidate, run: async () => { throw Object.assign(new Error('lost'), {code: 'film_person_unavailable'}); }}).catch(() => null);
    assert.equal(await Editor.settlePersonReceipts(envOf(f3), {now: '2026-12-05T10:10:00.000Z'}), 1, 'the settlement pass of the lane replays it from the durable decision');
    assert.deepEqual(plain(receipts(f3)).map(item => item.state), ['applied']);
  }
  exec(file, "UPDATE owner_review_authority SET writes='held' WHERE id=1;");
  assert.equal(await code(Editor.registerOwnerDecision(envOf(file), {sourceKey: TD, decision: {...decisionOf(file), id: 'e-2'}})), 'person_owner_registration_writes_held');
}

console.log('Canonical Person S2/S2b: native-first resolver, reversible merge and split, per-row rejection passed');
