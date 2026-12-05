// AIR-753 (ADR 0236 card S2): the extended resolver, the reversible merge and split writers and the causal correction command.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, a model or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {canonicalPersons} from '../src/domain/canonical-person.js';
import {chooseSurvivor, planFactScopes, planMerge, planSplit, mintSplitPersonId} from '../src/domain/canonical-person-membership.js';
import * as Store from '../src/canonical-person-store.js';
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
  // A conflicting key links nothing and is reported as quarantined, even when corroborating rows remain.
  const quarantined = canonicalPersons({persons: [P(TA), P(TD)], externalIds: [ev(TA, 'tmdb_person', '190'), ev(TD, 'tmdb_person', '190', {conflicting: true, trusted: false})]});
  assert.equal(quarantined.humans.length, 2, 'a quarantined key does not join the records its id would have joined');
  assert.ok(quarantined.candidates.some(item => item.quarantine === true && item.keys[0] === 'tmdb_person:190'));
  // Owner `different` on two records that share a trusted key: no join, and the issue names the key (decision 2). The derived-only mode keeps owner_split_same_key.
  const decisions = [{personIds: [TA, TD], verdict: 'different', at: '2026-12-01T00:00:00.000Z', basis: 'owner'}];
  const conflict = canonicalPersons({persons: [P(TA), P(TD)], externalIds: [], decisions});
  assert.equal(conflict.humans.length, 2);
  assert.deepEqual(conflict.issues.map(issue => issue.code), ['owner_key_conflict']);
  assert.equal(conflict.issues[0].key, 'tmdb_person:190');
  assert.equal(canonicalPersons({persons: [P(TA), P(TD)], decisions}).issues[0].code, 'owner_split_same_key');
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
  assert.equal(planMerge({persons: Array.from({length: 13}, (_, index) => ({id: 'p' + index, recordIds: ['r' + index]}))}).reason, 'bounded');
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
  assert.equal(planSplit({personId: 'P', recordIds: [LA, TA], separate: [TA], externalIds: [ev(LA, 'wikidata', 'Q1'), ev(TA, 'wikidata', 'Q1')]}).reason, 'shared_trusted_key', 'a shared trusted key must be quarantined before a split');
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
  // Two different trusted values of one scheme are two humans: the merge is refused in the batch.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q1', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  await write(file, {personId: TD, expectedRevision: rev(file, TD), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'wikidata', value: 'Q2', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  assert.equal(await code(merge(file, [TA, TD])), 'person_merge_unproven', 'competing trusted keys of one scheme: the resolver quarantines the clash and does not join');
  assert.equal(count(file, 'person_merge'), snapshot[1]);
  assert.equal(count(file, 'person_redirect'), 0);
  assert.equal(members(file, TD).join(), TD);
  // Another merge between the caller's read and its commit moves the set: the history fence refuses the stale plan.
  const file2 = world();
  await seed(file2, [TA, TD, LA]);
  const stale = Members.mergePersons(envOf(file2), {mergeId: 'late', personIds: [TA, TD], expectedRevisions: revisions(file2, [TA, TD]), basis: 'same_key', evidence: {}, at: AT});
  await stale;
  assert.equal(await code(Members.mergePersons(envOf(file2), {mergeId: 'late2', personIds: [TA, LA], expectedRevisions: {[TA]: 1, [LA]: 1}, basis: 'co_credit', at: AT})), 'film_person_revision_conflict', 'the Person moved since the caller read it');
  assert.equal(await code(Members.mergePersons(envOf(file2), {mergeId: 'late3', personIds: [TA, TD], expectedRevisions: {[TA]: 2, [TD]: 2}, basis: 'same_key', at: AT})), 'film_person_precondition', 'a retired Person cannot be merged again');
  // A quarantined key cannot be the basis of a merge.
  const file3 = world();
  await seed(file3, [TA, LA]);
  await addBridge(file3, TA);
  await addBridge(file3, LA);
  await Members.quarantineKey(envOf(file3), {scheme: 'imdb_nm', value: IMDB, recordIds: [LA], source: 'owner', observedAt: AT, expectedRevisions: {[LA]: 2}, at: AT});
  assert.equal(await code(merge(file3, [TA, LA], {expectedRevisions: revisions(file3, [TA, LA])})), 'person_merge_unproven', 'a rejected bridge row links nothing, whatever basis the caller claims');
  // ADR 0242: a native row cannot be rejected, by the writer and by the schema alike.
  assert.equal(await code(Members.quarantineKey(envOf(file3), {scheme: 'tmdb_person', value: '190', recordIds: [TA], source: 'owner', observedAt: AT, expectedRevisions: {[TA]: rev(file3, TA)}, at: AT})), 'person_native_key_fixed');
  assert.throws(() => exec(file3, `UPDATE person_record_external_id SET conflicting=1,trusted=0 WHERE record_id='${TA}' AND scheme='tmdb_person';`), /person_native_key_fixed/);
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

// 3.5 a split refuses to separate records that still share a trusted key; reject the wrong bridge row first (ADR 0242: a native key is never rejected)
{
  const file = world();
  await seed(file);
  await merge(file, [TA, TD]);
  // The native pair is never torn apart (the closure rule is S2b; S1b keeps the existing refusal under its existing code).
  assert.equal(await code(Members.splitPerson(envOf(file), {splitId: 's:shared', personId: TA, expectedRevision: rev(file, TA), separate: [TD], at: AT})), 'person_split_shared_key');
  assert.deepEqual(members(file, TA), [TA, TD].sort(), 'nothing moved');
  // A wrong cross-source link: the Letterboxd record joined the TMDB Person through a bridge key, and its bridge row is rejected before the detach.
  const file2 = world();
  await seed(file2, [TA, LA]);
  await addBridge(file2, TA);
  await addBridge(file2, LA);
  await merge(file2, [TA, LA], {basis: 'external_bridge'});
  assert.equal(await code(Members.splitPerson(envOf(file2), {splitId: 's:bridge', personId: TA, expectedRevision: rev(file2, TA), separate: [LA], at: AT})), 'person_split_shared_key');
  await Members.quarantineKey(envOf(file2), {scheme: 'imdb_nm', value: IMDB, recordIds: [LA], source: 'owner', observedAt: AT, provenance: {review: 'wrong'}, expectedRevisions: {[TA]: rev(file2, TA)}, at: AT});
  const done = await Members.splitPerson(envOf(file2), {splitId: 's:bridge', personId: TA, expectedRevision: rev(file2, TA), separate: [LA], at: AT});
  assert.deepEqual(members(file2, done.created[0].personId), [LA]);
  assert.deepEqual(members(file2, TA), [TA]);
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

// 3.7 the quarantine and the causal correction command, on a BRIDGE key (a native key is fixed, ADR 0242)
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [bridgeRow(TA)]}, {recordId: TD, source: 'tmdb', externalIds: [bridgeRow(TD)]}]});
  const key = ['imdb_nm', IMDB];
  const claim = () => count(file, 'person_key_claim', "scheme='imdb_nm' AND value='nm0000142'");
  const row = id => sql(file, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${id}' AND scheme='imdb_nm'`)[0];
  const state = () => Members.readKeyConflict(envOf(file), ...key);
  const quarantine = (observedAt, extra = {}) => Members.quarantineKey(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordIds: [TD], source: 'owner', observedAt, provenance: {review: observedAt}, expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const correct = (correctionId, generation, extra = {}) => Members.correctKeyConflict(envOf(file), {correctionId, scheme: 'imdb_nm', value: IMDB, conflictGeneration: generation, basis: 'owner', observedAt: '2026-12-07T10:00:00.000Z', rows: [{recordId: TD, trusted: true}], expectedRevisions: {[TA]: rev(file, TA)}, at: AT, ...extra});
  const snapshot = () => JSON.stringify([evidenceDump(file), count(file, 'person_key_claim'), rev(file, TA)]);

  assert.deepEqual(await state().then(item => [item.generation, item.open, claim()]), [0, false, 1]);
  // C1: the quarantine removes the claim; the corroborating row of the other record cannot re-claim it.
  const c1 = await quarantine('2026-12-06T10:00:00.000Z');
  assert.equal(c1.already, false);
  assert.deepEqual([row(TD), claim()], [{trusted: 0, conflicting: 1}, 1]);
  assert.deepEqual(row(TA), {trusted: 1, conflicting: 0}, 'the corroborating row of the other record is untouched');
  assert.deepEqual(await state().then(item => [item.generation, item.open]), [1, true]);
  // Ordinary re-observation and S1 corrections never clear it.
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  assert.equal(claim(), 1, 'a rejected row never removes the claim the other rows back (ADR 0242)');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', corrections: []}]})), 'film_person_invalid', 'S1 still fails closed');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, source: 'x', observedAt: AT}]}]})), 'person_native_key_fixed', 'a writer refuses to distrust a native row');
  assert.equal(await code(write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TA, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, conflicting: true, source: 'x', observedAt: AT}]}]})), 'person_native_key_fixed', 'nor to reject one');
  // A stale generation, an id of another shape and an incomplete resolution write nothing.
  const frozen = snapshot();
  assert.equal(await code(correct('r:early', 2)), 'person_correction_stale');
  assert.equal(await code(correct('r:wrong-rows', 1, {rows: [{recordId: TA, trusted: true}]})), 'person_correction_incomplete');
  assert.equal(await code(correct('r:revision', 1, {expectedRevisions: {[TA]: 99}})), 'film_person_revision_conflict', 'a lost revision race re-plans from the new state');
  assert.equal(await code(correct('r:bad-basis', 1, {basis: 'name'})), 'film_person_invalid');
  assert.equal(snapshot(), frozen, 'refused commands wrote nothing and bumped nothing');
  // R1 resolves C1: the claim is recomputed from the evidence in the same batch, and the history keeps both events.
  const r1 = await correct('r:1', 1);
  assert.equal(r1.already, false);
  assert.deepEqual([row(TD), claim()], [{trusted: 1, conflicting: 0}, 1]);
  assert.deepEqual(await state().then(item => [item.generation, item.open, item.corrections]), [1, false, ['r:1']]);
  const history = id => sql(file, `SELECT json_extract(e.value,'$.type') t,json_extract(e.value,'$.correctionId') c FROM person_record_external_id r,json_each(r.provenance_json,'$.events') e WHERE r.record_id='${id}' AND r.scheme='imdb_nm' ORDER BY e.key`);
  assert.deepEqual(history(TD), [{t: 'conflict', c: null}, {t: 'correction', c: 'r:1'}], 'the conflict event stays; nothing is overwritten');
  // Replay of C1 after R1: the consumed conflict is never reopened.
  assert.equal((await quarantine('2026-12-06T10:00:00.000Z')).already, true);
  assert.deepEqual([row(TD), claim()], [{trusted: 1, conflicting: 0}, 1]);
  // C2 opens a NEW generation.
  assert.equal((await quarantine('2026-12-08T10:00:00.000Z')).already, false);
  assert.deepEqual(await state().then(item => [item.generation, item.open]), [2, true]);
  assert.equal(claim(), 1);
  // Replay of R1 with a new revision and a new execution time: a proven no-op that does NOT clear C2, restores no claim and bumps nothing.
  const before = snapshot();
  const again = await correct('r:1', 1, {at: '2027-03-03T00:00:00.000Z', expectedRevisions: {[TA]: 123}});
  assert.equal(again.already, true);
  assert.equal(snapshot(), before);
  assert.deepEqual([row(TD), claim()], [{trusted: 0, conflicting: 1}, 1], 'C2 stands, the claim of the other row too');
  // A correction for C1 first delivered now (a different decision id, generation 1) is stale: no effect, no claim from a stale proof.
  assert.equal(await code(correct('r:late-for-c1', 1)), 'person_correction_stale');
  assert.equal(snapshot(), before);
  // An already consumed id is never reused for another decision.
  assert.equal(await code(correct('r:1', 1, {rows: [{recordId: TD, trusted: false}]})), 'person_correction_id_reused');
  // R2 resolves C2 (bound to generation 2). The key can also be resolved as distrusted: the record's key was wrong, and no claim exists.
  const r2 = await correct('r:2', 2, {rows: [{recordId: TD, trusted: false}], observedAt: '2026-12-09T10:00:00.000Z'});
  assert.equal(r2.already, false);
  assert.deepEqual([row(TD), claim()], [{trusted: 0, conflicting: 0}, 1], 'a distrusted row does not block the corroborating claim of the other record');
  assert.deepEqual(history(TD).map(item => item.t), ['conflict', 'correction', 'conflict', 'correction']);
}

// 3.8 quarantine and correction across two Persons, on a bridge key
{
  const file = world();
  await seed(file, [TA, TD]);
  await addBridge(file, TA);
  await addBridge(file, TD);
  const ids = [TA, TD];
  assert.equal(await code(Members.quarantineKey(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordIds: [TD, TA], source: 'owner', observedAt: AT, expectedRevisions: {[TA]: 2}, at: AT})), 'film_person_precondition', 'every Person holding a named row is fenced');
  const q = await Members.quarantineKey(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordIds: [TA, TD], source: 'owner', observedAt: AT, expectedRevisions: revisions(file, ids), at: AT});
  assert.deepEqual(plain(q.revisions), {[TA]: 3, [TD]: 3});
  const state = await Members.readKeyConflict(envOf(file), 'imdb_nm', IMDB);
  assert.equal(state.generation, 2, 'one conflict event on each of two records is two (record, event) pairs');
  assert.deepEqual(state.rows.map(item => item.conflicting), [true, true]);
  // Trusting both rows would leave two Persons claiming one key: they are the same human and must be merged first.
  const attempt = trusted => Members.correctKeyConflict(envOf(file), {correctionId: 'r:x', scheme: 'imdb_nm', value: IMDB, conflictGeneration: 2, basis: 'owner', observedAt: AT, rows: [{recordId: TA, trusted: true}, {recordId: TD, trusted}], expectedRevisions: revisions(file, ids), at: AT});
  assert.equal(await code(attempt(true)), 'person_correction_spans_persons');
  assert.equal((await Members.readKeyConflict(envOf(file), 'imdb_nm', IMDB)).open, true);
  const done = await attempt(false);
  assert.equal(done.already, false);
  assert.deepEqual(sql(file, 'SELECT record_id,trusted,conflicting FROM person_record_external_id WHERE scheme=\'imdb_nm\' ORDER BY record_id'), [LA, LD, TA, TD].filter(id => ids.includes(id)).sort().map(id => ({record_id: id, trusted: id === TA ? 1 : 0, conflicting: 0})));
  assert.deepEqual(plain(done.revisions), {[TA]: 4, [TD]: 4});
}

// 3.9 the proofs travel INSIDE the batch: a concurrent writer that slips in between the plan and the commit (without a revision bump) is still refused
{
  const file = world({enforce: true});
  await seed(file, [TA]);
  await write(file, {personId: TA, expectedRevision: rev(file, TA), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]});
  await Members.quarantineKey(envOf(file), {scheme: 'imdb_nm', value: IMDB, recordIds: [TD], source: 'owner', observedAt: '2026-12-06T10:00:00.000Z', expectedRevisions: {[TA]: rev(file, TA)}, at: AT});
  const racing = (inject) => ({DB: d1Standin(file, {onBatch: async () => { if (!racing.done) { racing.done = true; exec(file, inject); } }})});
  // A second conflict event lands (no revision bump) after the correction planned against generation 1: the generation proof in the batch fails.
  const event = JSON.stringify({type: 'conflict', source: 'owner', obtained: 'owner', observedAt: '2026-12-08T10:00:00.000Z', trusted: 0, provenance: null});
  const before = evidenceDump(file);
  const raced = racing(`UPDATE person_record_external_id SET provenance_json=json_insert(provenance_json,'$.events[#]',json('${event}')) WHERE record_id='${TD}' AND scheme='imdb_nm';`);
  assert.equal(await code(Members.correctKeyConflict(raced, {correctionId: 'r:race', scheme: 'imdb_nm', value: IMDB, conflictGeneration: 1, basis: 'owner', observedAt: AT, rows: [{recordId: TD, trusted: true}], expectedRevisions: {[TA]: rev(file, TA)}, at: AT})), 'film_person_precondition');
  assert.equal(count(file, 'person_key_claim', "scheme='imdb_nm'"), 0, 'no claim was restored from the stale proof');
  assert.equal(sql(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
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
  assert.equal(await code(merge(file, [TA, LA], {basis: 'owner'})), 'film_person_invalid', 'an owner basis needs decisions and a guard that proves them');
  assert.equal(await code(merge(file, [TA, LA], {basis: 'owner', ...ownerSame(TA, LA), decisions: []})), 'film_person_invalid');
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
  // (a) a key quarantined on a Person OUTSIDE the merge set invalidates the link between the others: the key is quarantined as a whole
  const file = world();
  await seed(file, [TA, TD, C]);
  await keyWrite(file, C, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, conflicting: true, source: 'owner', observedAt: AT}]});
  const before = [evidenceDump(file), count(file, 'person_merge'), rev(file, TA)].join('|');
  assert.equal(await code(merge(file, [TA, TD])), 'person_merge_unproven', 'a conflicting row of a third Person quarantines the key for the whole set');
  assert.equal([evidenceDump(file), count(file, 'person_merge'), rev(file, TA)].join('|'), before);
  // the same conflict arriving between the read and the commit is refused by the outside fence in the batch
  const file2 = world();
  await seed(file2, [TA, TD, C]);
  const late = {DB: d1Standin(file2, {onBatch: async statements => { if (!late.done && statements.some(item => /person_merge_member|INSERT INTO person_merge /.test(item.text))) { late.done = true; exec(file2, `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES ('${C}','${C}','tmdb_person','190',0,1,'owner','owner','${AT}','{"events":[]}');`); } }})};
  assert.equal(await code(Members.mergePersons(late, {mergeId: 'late-quarantine', personIds: [TA, TD], expectedRevisions: revisions(file2, [TA, TD]), basis: 'same_key', at: AT})), 'film_person_precondition', 'an off-set quarantine arriving before commit');
  assert.equal(count(file2, 'person_merge'), 0);
  // a third holder of the same trusted key is not in the set: the set is incomplete, not provable
  const file3 = world();
  await seed(file3, [TA, TD, C]);
  await keyWrite(file3, C, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}]});
  assert.equal(await code(merge(file3, [TA, TD])), 'person_merge_unproven', 'a third Person holding the same trusted key must be in the set');
  // (b) ambiguous co-credit: another record of the same Film and role with the same name competes
  const file4 = world();
  await seed(file4, [TA, LA, C]);
  assert.equal(await code(merge(file4, [TA, LA], {basis: 'co_credit'})), 'person_merge_unproven', 'a competing same-name credit in the same Film and role makes the co-credit ambiguous');
  assert.equal(count(file4, 'person_merge'), 0);
  // (c) owner decisions are not provable by a writer: refused for any basis, with or without a guard
  const owner = world();
  await seed(owner, [TA, TD, LA]);
  const forged = {decisions: [{personIds: [TD, LA], verdict: 'same', at: AT, basis: 'owner_review'}], guards: [{sql: '1=1', params: []}]};
  assert.equal(await code(merge(owner, [TA, TD], {...forged})), 'person_owner_authority_unavailable');
  assert.equal(await code(merge(owner, [TA, TD], {basis: 'owner', ...forged})), 'film_person_invalid');
  assert.equal(await code(Members.splitPerson(envOf(owner), {splitId: 's:forged', personId: TA, expectedRevision: rev(owner, TA), separate: [TD], at: AT, ...forged})), 'person_owner_authority_unavailable');
  assert.equal(count(owner, 'person_merge'), 0);
  // (d) a stored record without an explicit key row is not linked through the key its id implies
  const bare = world();
  await seed(bare, [TD]);
  await write(bare, {personId: TA, expectedRevision: 0, records: [{recordId: TA, source: 'tmdb', aliases: [{value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT}]}]});
  assert.equal(await code(merge(bare, [TA, TD])), 'person_merge_unproven', 'an implied key is not authoritative evidence in a writer');
  // (e) split regroups by the complete evidence: co-credit between two separated records keeps them one Person
  const split = world();
  await seed(split, [TA, LA]);
  await merge(split, [TA, LA], {basis: 'co_credit', mergeId: 'm:cc'});
  await keyWrite(split, TA, C, {externalIds: [{scheme: 'tmdb_person', value: '191', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Another Person', source: 'tmdb', type: 'credit', observedAt: AT}]});
  const out = await Members.splitPerson(envOf(split), {splitId: 's:cc', personId: TA, expectedRevision: rev(split, TA), separate: [LA, TA], at: AT});
  assert.equal(out.created.length, 1, 'two separated records that are one human by a verified co-credit stay one new Person');
  assert.deepEqual(plain(out.created[0].recordIds), [LA, TA].sort());
  assert.deepEqual(members(split, TA), [C]);
  // a key conflicting on a STAYING record quarantines it for the leaving records too
  const quarantined = world();
  await seed(quarantined, [TA, TD]);
  await merge(quarantined, [TA, TD], {mergeId: 'm:key'});
  await keyWrite(quarantined, TA, C, {externalIds: [{scheme: 'tmdb_person', value: '190', trusted: false, conflicting: true, source: 'owner', observedAt: AT}]});
  const apart = await Members.splitPerson(envOf(quarantined), {splitId: 's:quarantined', personId: TA, expectedRevision: rev(quarantined, TA), separate: [TA, TD], at: AT});
  assert.equal(apart.created.length, 2, 'a key conflicting on a staying record no longer links the leaving records');
  // (f) replay identity includes the command: the same id with another command is refused even where the membership matches
  const replay = world();
  await seed(replay, [TA, TD]);
  await merge(replay, [TA, TD], {mergeId: 'r1'});
  assert.equal(await code(Members.mergePersons(envOf(replay), {mergeId: 'r1', personIds: [TA, TD], expectedRevisions: {}, basis: 'external_bridge', at: AT})), 'person_merge_id_reused');
  // (g) per-record conflict tokens: the same observation first delivered to another record is a NEW conflict
  const gen = world();
  await seed(gen, [TA, TD]);
  await addBridge(gen, TA);
  await addBridge(gen, TD);
  const q = (record, observedAt, extra = {}) => Members.quarantineKey(envOf(gen), {scheme: 'imdb_nm', value: IMDB, recordIds: [record], source: 'owner', observedAt, expectedRevisions: {[record === TD ? TD : TA]: rev(gen, record === TD ? TD : TA)}, at: AT, ...extra});
  await q(TD, '2026-12-06T10:00:00.000Z');
  await q(TA, '2026-12-07T10:00:00.000Z');
  assert.equal((await Members.readKeyConflict(envOf(gen), 'imdb_nm', IMDB)).generation, 2);
  await q(TD, '2026-12-07T10:00:00.000Z');
  assert.equal((await Members.readKeyConflict(envOf(gen), 'imdb_nm', IMDB)).generation, 3, 'C1 delivered to the second record is a new (record, event) pair');
  const stale = Members.correctKeyConflict(envOf(gen), {correctionId: 'c:old', scheme: 'imdb_nm', value: IMDB, conflictGeneration: 2, basis: 'owner', observedAt: AT, rows: [{recordId: TA, trusted: true}, {recordId: TD, trusted: false}], expectedRevisions: revisions(gen, [TA, TD]), at: AT});
  assert.equal(await code(stale), 'person_correction_stale', 'a correction planned before that delivery must not clear it');
  // (h) old source evidence does not undo an explicit correction through the S1 upsert
  const post = world();
  await seed(post, [TA, TD]);
  await addBridge(post, TA);
  await addBridge(post, TD);
  await Members.quarantineKey(envOf(post), {scheme: 'imdb_nm', value: IMDB, recordIds: [TD], source: 'owner', observedAt: '2026-12-06T10:00:00.000Z', expectedRevisions: {[TD]: rev(post, TD)}, at: AT});
  await Members.correctKeyConflict(envOf(post), {correctionId: 'c:distrust', scheme: 'imdb_nm', value: IMDB, conflictGeneration: 1, basis: 'owner', observedAt: '2026-12-07T10:00:00.000Z', rows: [{recordId: TD, trusted: false}], expectedRevisions: revisions(post, [TA, TD]), at: AT});
  const row = () => sql(post, `SELECT trusted,conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0];
  assert.deepEqual(row(), {trusted: 0, conflicting: 0});
  await write(post, {personId: TD, expectedRevision: rev(post, TD), records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'credit', observedAt: '2026-12-01T10:00:00.000Z'}]}]});
  assert.deepEqual(row(), {trusted: 0, conflicting: 0}, 'the old trusted observation does not restore trust');
  // (i) the caller guards apply to quarantine and correction, on first application and on replay
  const guarded = world();
  await seed(guarded, [TA, TD]);
  await addBridge(guarded, TA);
  await addBridge(guarded, TD);
  const bad = [{sql: '1=0', params: []}];
  const qin = {scheme: 'imdb_nm', value: IMDB, recordIds: [TD], source: 'owner', observedAt: '2026-12-06T10:00:00.000Z', expectedRevisions: {[TD]: 2}, at: AT};
  assert.equal(await code(Members.quarantineKey(envOf(guarded), {...qin, guards: bad})), 'film_person_precondition');
  assert.equal(count(guarded, 'person_record_external_id', 'conflicting=1'), 0);
  await Members.quarantineKey(envOf(guarded), qin);
  assert.equal(await code(Members.quarantineKey(envOf(guarded), {...qin, guards: bad})), 'film_person_precondition', 'a stale guard on a quarantine replay');
  const cin = {correctionId: 'c:g', scheme: 'imdb_nm', value: IMDB, conflictGeneration: 1, basis: 'owner', observedAt: AT, rows: [{recordId: TD, trusted: false}], expectedRevisions: revisions(guarded, [TA, TD]), at: AT};
  assert.equal(await code(Members.correctKeyConflict(envOf(guarded), {...cin, guards: bad})), 'film_person_precondition');
  assert.equal(count(guarded, 'person_record_external_id', 'conflicting=1'), 1);
  await Members.correctKeyConflict(envOf(guarded), cin);
  assert.equal(await code(Members.correctKeyConflict(envOf(guarded), {...cin, guards: bad})), 'film_person_precondition', 'a stale guard on a correction replay');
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
  await attempt(inject => ({onQuery: async text => { if (/SELECT COALESCE\(\(SELECT revision FROM canonical_revision WHERE kind='person' AND id='person:tmdb_actor\/191'/.test(text)) await inject(); }}));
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
  const racing = {DB: d1Standin(holder, {onQuery: async text => { if (!moved && /SELECT COALESCE\(\(SELECT revision FROM canonical_revision WHERE kind='person' AND id='person:tmdb_actor\/191'/.test(text)) { moved = true; await Members.mergePersons(envOf(holder), {mergeId: 'm:tc', personIds: [TA, C], expectedRevisions: revisions(holder, [TA, C]), basis: 'same_key', at: AT}); } }})};
  const outcome = await code(coCredit(holder, [LD, TD], racing));
  assert.ok(moved && (outcome === 'person_merge_unproven' || outcome === 'film_person_precondition'), 'refused: ' + outcome);
  assert.equal(count(holder, 'person_merge', "merge_id='m:co'"), 0);
  // (d) split: a separated singleton's only co-credit neighbour on ANY of its slots joins it, so the split is unproven; with a competing partner it is lawful.
  const split = world();
  verifyFilm2(split);
  await seed(split, [TA, TD, LD]);
  await merge(split, [TA, TD]);
  await write(split, {personId: LD, expectedRevision: rev(split, LD), records: [{recordId: LD, source: 'letterboxd', credits: [{filmId: 'film:tmdb:2', role: 'director', source: 'letterboxd', sourceOrdinal: 1, observedAt: AT}]}]});
  await write(split, {personId: TA, expectedRevision: rev(split, TA), records: [{recordId: TD, source: 'tmdb', credits: [{filmId: 'film:tmdb:2', role: 'director', source: 'tmdb', sourceOrdinal: 1, observedAt: AT}]}]});
  exec(split, "DELETE FROM person_record_external_id WHERE record_id='" + TD + "';"); // a record with no stored key evidence: only the co-credit rule can relate it
  assert.equal(await code(Members.splitPerson(envOf(split), {splitId: 's:13', personId: TA, expectedRevision: rev(split, TA), separate: [TD], at: AT})), 'person_split_unproven');
  assert.equal(count(split, 'person_merge', "merge_id='s:13'"), 0);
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
  const reject = () => Members.quarantineKey(envOf(rej), {scheme: 'tmdb_person', value: '190', recordIds: [B], source: 'owner', observedAt: AT, expectedRevisions: {[B]: rev(rej, B)}, at: AT});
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

console.log('Canonical Person S2: extended resolver, reversible merge and split, quarantine and causal correction passed');
