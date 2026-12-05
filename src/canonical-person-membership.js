// AIR-753 / ADR 0236 (Accepted) card S2. The DORMANT reversible membership writers of the Canonical Person: merge, split, key quarantine and the one causal correction command.
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs the Canonical Person schema of card S1 (migration 0058, applied only by card O1).
// It never writes the legacy `person_external_id`, `person_alias` or `film_person_credit`, never changes an authority marker and enforces a claim only while canonical_person_authority.claims is `enforce`.
//
// Merge and split change MEMBERSHIP, never data (decision 1). Every evidence row is keyed by its record_id and is never rewritten, copied or deleted: only the denormalized `person_id` copy follows the record,
// in the same fenced batch as the membership change. A merge retires the other Persons with `person_redirect`; a split mints a FRESH id (never a retired one) for each separated group.
//
// One call is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js), carries the commit-time proofs of src/canonical-person-store.js (Film/Person marker d1/open at the generation read, the revision of EVERY
// Person it touches, the person authority generation and claims switch, no redirect) and bumps the revision of every Person whose membership or evidence it changes. A replay is PROVEN in the batch (the ledger row
// or the stored event, with the same content) and writes nothing; it never re-applies an already consumed decision, whatever the membership is by then. A batch that proves false rolls back whole.
//
// Receipt contract: a call may carry `receiptMark` ({requestId, attempt, now, target: {kind: 'person', id}}), the same atomic tail as writeRecordEvidence. The target is the SURVIVOR of a merge, the Person that
// was split, or the Person with the lowest id among those a quarantine or a correction touches; a replay carries no receipt tail.
import {assertWritable, database, failed, many, one, readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {PERSON_STATEMENT_CAP, readPersonSchema} from './canonical-person-store.js';
import {MERGE_PERSON_CAP, MERGE_RECORD_CAP, SPLIT_GROUP_CAP, evidenceDigest, mintSplitPersonId, planFactScopes, planMerge, planSplit, stableJson} from './domain/canonical-person-membership.js';

export const MERGE_BASES = Object.freeze(['same_key', 'external_bridge', 'co_credit', 'owner', 'reconciliation']);
export const CORRECTION_BASES = Object.freeze(['owner', 'evidence']);
const KEY_ROWS_CAP = 12;
const PERSON_ID = /^person:.+/;
const KEY_SCHEMES = new Set(['tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person']);

const text = (value, max = 300) => { if (typeof value !== 'string' || !value || value.length > max) throw failed('film_person_invalid'); return value; };
const personId = value => { if (typeof value !== 'string' || !PERSON_ID.test(value) || value.length > 300) throw failed('film_person_invalid'); return value; };
const marks = list => list.map(() => '?').join(',');
const sortedUnique = values => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const assertion = (condition, params) => [fenced.assertSql(condition), params];

async function readyAuthority(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  return schema;
}

// The commit-time proofs every call carries, a replay included.
function prefix(gate, entities, authority, ids) {
  const out = fenced.head(gate, entities);
  out.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)', [authority.generation, authority.claims]));
  if (ids.length) {
    out.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(ids) + '))=? AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id IN (' + marks(ids) + '))', [...ids, ids.length, ...ids]));
  }
  return out;
}

function expectedOf(input, ids) {
  const given = input?.expectedRevisions;
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw failed('film_person_invalid');
  const keys = Object.keys(given).sort();
  if (keys.length !== ids.length || keys.some((key, index) => key !== [...ids].sort()[index])) throw failed('film_person_precondition');
  return ids.map(id => ({kind: 'person', id, expected: fenced.revisionOf(given[id])}));
}

function errorOf(error) {
  const message = String(error?.cause?.message || error?.message || error);
  if (/person_key_claim_conflict/.test(message)) return failed('person_key_claim_conflict', error.cause || error);
  if (/person_record_membership|person_record_marker|canonical_person_marker/.test(message)) return failed('film_person_precondition', error.cause || error);
  return error;
}

async function commit(env, gate, statements, entities, tail) {
  if (statements.length > PERSON_STATEMENT_CAP) throw failed('film_person_bounded');
  try { await fenced.commit(env, gate, statements, entities, tail); } catch (error) { throw errorOf(error); }
}

// The newest ledger row that involves one of the Persons: the parent of the next row and, asserted in the batch, a fence on the whole membership history of the set.
async function latestMerge(db, ids) {
  const row = await one(db, 'SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1', ids);
  return row ? row.merge_id : null;
}
const parentGuard = (ids, parent) => assertion('(SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1) IS ?', [...ids, parent]);

// The claims of the keys the given Person evidences, recomputed from the evidence (a pure function of it, decision 2): one Person holding every trusted non-conflicting row and no conflicting row.
const CLAIMS_OF = 'INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT e.scheme,e.value,MIN(e.person_id),? FROM person_record_external_id e WHERE e.trusted=1 AND e.conflicting=0 '
  + 'AND EXISTS (SELECT 1 FROM person_record_external_id x WHERE x.scheme=e.scheme AND x.value=e.value AND x.person_id=?) GROUP BY e.scheme,e.value '
  + 'HAVING COUNT(DISTINCT e.person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id c WHERE c.scheme=e.scheme AND c.value=e.value AND c.conflicting=1)';
const CHILD_TABLES = Object.freeze(['person_record_external_id', 'person_record_alias', 'film_person_credit_record']);

async function personFacts(db, ids) {
  const out = [];
  for (const id of ids) {
    const person = await one(db, 'SELECT id FROM person WHERE id=?', [id]);
    if (!person) throw failed('film_person_precondition');
    if (await one(db, 'SELECT 1 AS present FROM person_redirect WHERE from_id=?', [id])) throw failed('film_person_precondition');
    const records = await many(db, 'SELECT record_id,source FROM person_record WHERE person_id=? ORDER BY record_id', [id]);
    const keys = await many(db, 'SELECT DISTINCT scheme,value FROM person_record_external_id WHERE person_id=? AND trusted=1 AND conflicting=0 ORDER BY scheme,value', [id]);
    out.push({id, recordIds: records.map(row => row.record_id), keys});
  }
  return out;
}

// MERGE: the listed Persons become one. The survivor is deterministic (a trusted TMDB key, a Letterboxd key, the smallest id); the others are retired with a redirect and keep their ids resolvable.
// input: {mergeId (the stable identity of the decision), personIds (2 to MERGE_PERSON_CAP), expectedRevisions: {personId: revision} for EVERY listed Person, basis, evidence (the document the ledger digests),
//         keys?: ['scheme:value'] (the keys the merge stands on: none may be conflicting), at, guards?, receiptMark?}
// Refused (`film_person_precondition`) when the listed Persons hold two different trusted values of one scheme, a key the merge stands on is quarantined, or another merge touched the set since the caller read it.
export async function mergePersons(env, input) {
  const mergeId = text(input?.mergeId, 200), at = text(input?.at, 32);
  const basis = input?.basis;
  if (!MERGE_BASES.includes(basis)) throw failed('film_person_invalid');
  if (!Array.isArray(input.personIds)) throw failed('film_person_invalid');
  const ids = sortedUnique(input.personIds.map(personId));
  if (ids.length !== input.personIds.length) throw failed('film_person_invalid');
  const keys = sortedUnique((input.keys || []).map(key => text(key, 220)));
  const digest = await evidenceDigest({kind: 'merge', basis, personIds: ids, keys, evidence: input.evidence ?? null});
  const guards = [];
  for (const guard of input.guards || []) {
    if (!guard || typeof guard.sql !== 'string' || !Array.isArray(guard.params) || guard.params.some(value => value === undefined)) throw failed('film_person_invalid');
    guards.push(assertion(guard.sql, guard.params));
  }
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const stored = await one(db, 'SELECT kind,basis,evidence_digest,survivor_person_id FROM person_merge WHERE merge_id=?', [mergeId]);
  if (stored) {
    if (stored.kind !== 'merge' || stored.basis !== basis || stored.evidence_digest !== digest) throw failed('person_merge_id_reused');
    // A true replay: proven in the batch, written nothing, no revision asserted or bumped (the membership has moved on since), never applied again.
    const statements = fenced.head(gate, []);
    statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind=? AND basis=? AND evidence_digest=?)', [mergeId, 'merge', basis, digest]));
    await commit(env, gate, statements, [], []);
    return {mergeId, survivor: stored.survivor_person_id, already: true};
  }
  const entities = expectedOf(input, ids);
  const facts = await personFacts(db, ids);
  const plan = planMerge({persons: facts});
  if (!plan.ok) throw failed(plan.reason === 'bounded' ? 'film_person_bounded' : 'film_person_invalid');
  const survivor = plan.survivor;
  const parent = await latestMerge(db, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: survivor});
  const expected = new Map(entities.map(entity => [entity.id, entity.expected]));
  const moving = plan.moving;
  const losers = plan.retired;
  const statements = prefix(gate, entities, authority, ids);
  statements.push(parentGuard(ids, parent), ...guards);
  // No two different trusted values of one scheme among the Persons being joined (they would be two humans), and no key the merge stands on may be quarantined.
  statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record_external_id a JOIN person_record_external_id b ON a.scheme=b.scheme AND a.value<>b.value WHERE a.person_id IN (' + marks(ids) + ') AND b.person_id IN (' + marks(ids) + ') AND a.trusted=1 AND a.conflicting=0 AND b.trusted=1 AND b.conflicting=0)', [...ids, ...ids]));
  for (const key of keys) {
    const [scheme, ...rest] = key.split(':');
    if (!KEY_SCHEMES.has(scheme) || !rest.length) throw failed('film_person_invalid');
    statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)', [scheme, rest.join(':')]));
  }
  // Every moving record still belongs to the Person the plan read it under, and no record appeared or left meanwhile.
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id IN (' + marks(ids) + '))=? AND (SELECT COUNT(*) FROM person_record WHERE (record_id||char(10)||person_id) IN (' + marks(moving) + '))=?',
    [...ids, facts.reduce((sum, item) => sum + item.recordIds.length, 0), ...moving.map(item => item.recordId + '\n' + item.from), moving.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [mergeId, parent, 'merge', survivor, basis, digest, at]]);
  statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) VALUES ' + moving.map(() => '(?,?,?,?)').join(','), moving.flatMap(item => [mergeId, item.recordId, item.from, survivor])]);
  // The claims of every key the set evidences go first: a claim may not stay with a Person the evidence row is leaving (the schema trigger refuses it).
  statements.push(['DELETE FROM person_key_claim WHERE person_id IN (' + marks(ids) + ') OR EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.scheme=person_key_claim.scheme AND e.value=person_key_claim.value AND e.person_id IN (' + marks(ids) + '))', [...ids, ...ids]]);
  statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE person_id IN (' + marks(losers) + ')', [survivor, at, ...losers]]);
  for (const table of CHILD_TABLES) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE person_id IN (' + marks(losers) + ')', [survivor, ...losers]]);
  // A redirect that already points at a retired Person is repointed, so a chain of merges stays one hop.
  statements.push(['UPDATE person_redirect SET to_person_id=? WHERE to_person_id IN (' + marks(losers) + ')', [survivor, ...losers]]);
  statements.push(['INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ' + losers.map(() => '(?,?,?)').join(','), losers.flatMap(id => [id, survivor, at])]);
  if (authority.claims === 'enforce') statements.push([CLAIMS_OF, [expected.get(survivor) + 1, survivor]]);
  for (const id of ids) statements.push([fenced.BUMP, ['person', id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {mergeId, survivor, retired: losers, moved: moving.map(item => item.recordId), revisions: Object.fromEntries(ids.map(id => [id, expected.get(id) + 1])), already: false};
}

// SPLIT: records leave a Person. Each separated group becomes a NEW Person with a fresh id (never a retired one); the remaining records stay with the original, which keeps its id and its redirects.
// The separated records are regrouped by the single resolver from current evidence (planSplit); each record carries all of its own aliases, ids, credits, ordinals and portrait evidence with it, including rows imported
// after the merge, because they were written against its record_id.
// input: {splitId (the stable identity of the decision), personId, expectedRevision, separate: [recordId...], resolver?: {persons, externalIds, credits, films, decisions} (the records the resolver reads),
//         reverts?: mergeId, facts?: [{factId, kind, scope: [recordId...]}], basis evidence, at, receiptMark?}
// Person-level facts keep their scope: a fact wholly inside one resulting Person goes with it, a fact spanning both is transferred to neither (see planFactScopes); the returned `scopes` is that plan, which the
// writers of the Person state (card S5) apply. A shared trusted key between a leaving and a staying record refuses the split: the key must be quarantined first (decision 2).
export async function splitPerson(env, input) {
  const splitId = text(input?.splitId, 200), at = text(input?.at, 32), person = personId(input?.personId);
  if (!Array.isArray(input.separate) || !input.separate.length) throw failed('film_person_invalid');
  const separate = sortedUnique(input.separate.map(personId));
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const digest = await evidenceDigest({kind: 'split', personId: person, separate, reverts: input.reverts ?? null, evidence: input.evidence ?? null});
  const stored = await one(db, 'SELECT kind,basis,evidence_digest,survivor_person_id FROM person_merge WHERE merge_id=?', [splitId]);
  if (stored) {
    if (stored.kind !== 'split' || stored.evidence_digest !== digest) throw failed('person_merge_id_reused');
    const statements = fenced.head(gate, []);
    statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind=? AND evidence_digest=?)', [splitId, 'split', digest]));
    await commit(env, gate, statements, [], []);
    return {splitId, personId: stored.survivor_person_id, already: true};
  }
  const expectedRevision = fenced.revisionOf(input.expectedRevision);
  const [facts] = await personFacts(db, [person]);
  const keyRows = await many(db, 'SELECT record_id,scheme,value,trusted,conflicting FROM person_record_external_id WHERE person_id=?', [person]);
  const resolver = input.resolver || {};
  const plan = planSplit({personId: person, recordIds: facts.recordIds, separate, persons: resolver.persons ?? separate.map(id => ({id, original: null, aliases: [], localization: null})), externalIds: resolver.externalIds ?? keyRows.map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1})), credits: resolver.credits, films: resolver.films, decisions: resolver.decisions});
  if (!plan.ok) throw failed(plan.reason === 'shared_trusted_key' ? 'person_split_shared_key' : 'film_person_invalid');
  if (plan.groups.length > SPLIT_GROUP_CAP) throw failed('film_person_bounded');
  const groups = [];
  for (const recordIds of plan.groups) groups.push({personId: await mintSplitPersonId({splitId, recordIds}), recordIds});
  const created = groups.map(group => group.personId);
  const entities = [{kind: 'person', id: person, expected: expectedRevision}, ...created.map(id => ({kind: 'person', id, expected: 0}))];
  const parent = await latestMerge(db, [person]);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: person});
  const all = [person, ...created];
  const moving = groups.flatMap(group => group.recordIds.map(recordId => ({recordId, to: group.personId})));
  const statements = fenced.head(gate, entities);
  statements.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)', [authority.generation, authority.claims]));
  statements.push(assertion('EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id IN (' + marks(all) + '))', [person, ...all]));
  statements.push(parentGuard([person], parent));
  if (input.reverts !== undefined) {
    text(input.reverts, 200);
    statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND reverted_by IS NULL AND survivor_person_id=?)", [input.reverts, person]));
  }
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=?)=? AND (SELECT COUNT(*) FROM person_record WHERE person_id=? AND record_id IN (' + marks(moving) + '))=?', [person, facts.recordIds.length, person, ...moving.map(item => item.recordId), moving.length]));
  for (const group of groups) statements.push(['INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,1,?) ON CONFLICT(id) DO NOTHING', [group.personId, group.personId, at]]);
  statements.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(created) + ') AND role_id=id)=?', [...created, created.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [splitId, parent, 'split', person, 'split', digest, at]]);
  statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) VALUES ' + moving.map(() => '(?,?,?,?)').join(','), moving.flatMap(item => [splitId, item.recordId, person, item.to])]);
  if (input.reverts !== undefined) {
    statements.push(['UPDATE person_merge SET reverted_by=? WHERE merge_id=? AND reverted_by IS NULL', [splitId, input.reverts]]);
    statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [input.reverts, splitId]));
  }
  statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);
  for (const group of groups) {
    statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE record_id IN (' + marks(group.recordIds) + ')', [group.personId, at, ...group.recordIds]]);
    for (const table of CHILD_TABLES) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE record_id IN (' + marks(group.recordIds) + ')', [group.personId, ...group.recordIds]]);
  }
  // After the move no trusted, non-conflicting key may sit on two of these Persons: that is a same-key conflict and is quarantined, never split.
  statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record_external_id a JOIN person_record_external_id b ON a.scheme=b.scheme AND a.value=b.value AND a.person_id<>b.person_id WHERE a.person_id IN (' + marks(all) + ') AND b.person_id IN (' + marks(all) + ') AND a.trusted=1 AND a.conflicting=0 AND b.trusted=1 AND b.conflicting=0)', [...all, ...all]));
  if (authority.claims === 'enforce') for (const id of all) statements.push([CLAIMS_OF, [id === person ? expectedRevision + 1 : 1, id]]);
  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);
  await commit(env, gate, statements, entities, tail);
  const after = [{personId: person, recordIds: plan.staying}, ...groups];
  return {splitId, personId: person, created: groups, staying: plan.staying, scopes: planFactScopes({facts: input.facts, groups: after}), revisions: {[person]: expectedRevision + 1, ...Object.fromEntries(created.map(id => [id, 1]))}, already: false};
}

// The conflict state of one key, read-only: its generation (the number of distinct conflict events ever recorded for it, monotonic), whether a conflict is open, the evidence rows, the corrections already
// consumed and the Persons (with their revisions) a command on the key must fence.
export async function readKeyConflict(env, scheme, value) {
  if (!KEY_SCHEMES.has(scheme)) throw failed('film_person_invalid');
  text(value, 200);
  const db = database(env);
  const rows = await many(db, 'SELECT record_id,person_id,trusted,conflicting,provenance_json FROM person_record_external_id WHERE scheme=? AND value=? ORDER BY record_id', [scheme, value]);
  const conflicts = new Set(), corrections = new Map();
  for (const row of rows) {
    let events = [];
    try { events = JSON.parse(row.provenance_json || '{}').events || []; } catch { events = []; }
    for (const event of events) {
      if (event?.type === 'conflict') conflicts.add(stableJson(event));
      if (event?.type === 'correction' && typeof event.correctionId === 'string') corrections.set(event.correctionId, stableJson(event));
    }
  }
  const personIds = sortedUnique(rows.map(row => row.person_id));
  const persons = [];
  for (const id of personIds) {
    const revision = await one(db, "SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=?),0) AS revision", [id]);
    persons.push({id, revision: Number(revision.revision)});
  }
  return {scheme, value, generation: conflicts.size, open: rows.some(row => row.conflicting === 1), rows: rows.map(row => ({recordId: row.record_id, personId: row.person_id, trusted: row.trusted === 1, conflicting: row.conflicting === 1})), corrections: [...corrections.keys()].sort(), persons};
}

const CONFLICT_COUNT = "(SELECT COUNT(DISTINCT e.value) FROM person_record_external_id r, json_each(r.provenance_json,'$.events') e WHERE r.scheme=? AND r.value=? AND json_extract(e.value,'$.type')='conflict')";
const CORRECTION_STORED = "EXISTS (SELECT 1 FROM person_record_external_id r, json_each(r.provenance_json,'$.events') e WHERE r.scheme=? AND r.value=? AND json_extract(e.value,'$.type')='correction' AND json_extract(e.value,'$.correctionId')=?)";
const HISTORY_OK = "NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND (provenance_json IS NULL OR json_valid(provenance_json)=0 OR json_type(provenance_json,'$.events') IS NOT 'array'))";
const EVENT_STORED = "EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";

// QUARANTINE: the owner said `different` between records that share a trusted key (decision 2), or a source disagreed. The key is marked conflicting on the NAMED competing rows only, in ONE fenced batch across all
// the Persons holding them: the claim is removed, the records stay where they are, the corroborating rows elsewhere are untouched and can never re-claim the key. The event has the shape of the S1 conflict event, so a redelivery
// (the same source observation, whatever the execution time and revision) is a no-op and counts once in the key's generation.
// input: {scheme, value, recordIds, source, observedAt (the SOURCE's time), provenance?, expectedRevisions (every Person holding a named row), at, receiptMark?}
export async function quarantineKey(env, input) {
  const scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32);
  if (!KEY_SCHEMES.has(scheme) || !Array.isArray(input.recordIds) || !input.recordIds.length || input.recordIds.length > KEY_ROWS_CAP) throw failed('film_person_invalid');
  const recordIds = sortedUnique(input.recordIds.map(personId));
  // The exact key order of the S1 conflict event (src/canonical-person-store.js evidenceOf), because the stored-event proofs compare the JSON text.
  const event = JSON.stringify({type: 'conflict', source: text(input.source, 64), obtained: 'owner', observedAt: text(input.observedAt, 32), trusted: 0, provenance: input.provenance === undefined ? null : input.provenance});
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const rows = await many(db, 'SELECT record_id,person_id,provenance_json FROM person_record_external_id WHERE scheme=? AND value=? AND record_id IN (' + marks(recordIds) + ') ORDER BY record_id', [scheme, value, ...recordIds]);
  if (rows.length !== recordIds.length) throw failed('film_person_precondition');
  const storedEvery = rows.every(row => { try { return (JSON.parse(row.provenance_json || '{}').events || []).some(item => JSON.stringify(item) === event); } catch { return false; } });
  if (storedEvery) {
    const statements = fenced.head(gate, []);
    for (const id of recordIds) statements.push(assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND ' + EVENT_STORED + ')', [id, scheme, value, event]));
    await commit(env, gate, statements, [], []);
    return {scheme, value, already: true};
  }
  const ids = sortedUnique(rows.map(row => row.person_id));
  const entities = expectedOf(input, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: ids[0]});
  const statements = prefix(gate, entities, authority, ids);
  statements.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE scheme=? AND value=? AND record_id IN (' + marks(recordIds) + ') AND person_id IN (' + marks(ids) + '))=?', [scheme, value, ...recordIds, ...ids, recordIds.length]));
  // A row without an event history (a legacy-shaped row) would lose the event: refuse the whole batch instead.
  statements.push(assertion(HISTORY_OK, [scheme, value]));
  for (const id of recordIds) {
    statements.push(['UPDATE person_record_external_id SET conflicting=1,trusted=0,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND NOT ' + EVENT_STORED, [event, id, scheme, value, event]]);
  }
  statements.push(['DELETE FROM person_key_claim WHERE scheme=? AND value=?', [scheme, value]]);
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {scheme, value, already: false, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

// THE CAUSAL CORRECTION COMMAND (AIR-753 acceptance from the S1 review): the only way a quarantined key regains trust. S1 stores the conflict and its evidence and never clears it; this command does, and only when
// the decision is
//   - stable: `correctionId` is the identity of the DECISION (an owner review, a verified source observation), never of an invocation: `at`, the revision and the retry do not enter it. A correction already consumed
//     is a replay and never applies again, even while a LATER conflict on the same key is open;
//   - causal: bound to the CURRENT conflict by `conflictGeneration` (readKeyConflict), proven INSIDE the same fenced batch against the evidence rows. A correction first delivered after a newer conflict opened is stale
//     (`person_correction_stale`) and writes nothing, and no old proof can restore a claim;
//   - complete: it names every row of the key that is conflicting and says, per row, whether that record's key is trusted again; trusted rows may span ONE Person only (otherwise the Persons are the same human and
//     must be merged first, or a row must be distrusted);
//   - lossless: the decision is appended to the history of each row it resolves (provenance_json events); the conflict event stays.
// The claim is recomputed in the same batch as a pure function of the evidence and the Persons' revisions are asserted and bumped.
// input: {correctionId, scheme, value, conflictGeneration, basis: owner|evidence, observedAt (the decision's own time), rows: [{recordId, trusted}], reason?, expectedRevisions (every Person holding a row of the key), at, receiptMark?}
export async function correctKeyConflict(env, input) {
  const correctionId = text(input?.correctionId, 200), scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32);
  if (!KEY_SCHEMES.has(scheme) || !CORRECTION_BASES.includes(input.basis) || !Number.isInteger(input.conflictGeneration) || input.conflictGeneration < 1) throw failed('film_person_invalid');
  if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > KEY_ROWS_CAP) throw failed('film_person_invalid');
  const decided = new Map();
  for (const row of input.rows) {
    if (!row || typeof row.trusted !== 'boolean') throw failed('film_person_invalid');
    const id = personId(row.recordId);
    if (decided.has(id)) throw failed('film_person_invalid');
    decided.set(id, row.trusted);
  }
  const resolution = [...decided.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([recordId, trusted]) => ({recordId, trusted}));
  const event = stableJson({type: 'correction', correctionId, conflictGeneration: input.conflictGeneration, basis: input.basis, observedAt: text(input.observedAt, 32), rows: resolution, reason: input.reason === undefined ? null : input.reason});
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const state = await readKeyConflict(env, scheme, value);
  if (state.corrections.includes(correctionId)) {
    // Consumed already. Only the same decision is a replay; the id is never reused for another one.
    const rows = await many(db, 'SELECT provenance_json FROM person_record_external_id WHERE scheme=? AND value=?', [scheme, value]);
    const same = rows.some(row => { try { return (JSON.parse(row.provenance_json || '{}').events || []).some(item => item?.type === 'correction' && item.correctionId === correctionId && stableJson(item) === event); } catch { return false; } });
    if (!same) throw failed('person_correction_id_reused');
    const statements = fenced.head(gate, []);
    statements.push(assertion(CORRECTION_STORED, [scheme, value, correctionId]));
    await commit(env, gate, statements, [], []);
    return {correctionId, scheme, value, already: true};
  }
  if (!state.open || state.generation !== input.conflictGeneration) throw failed('person_correction_stale');
  const conflicting = state.rows.filter(row => row.conflicting).map(row => row.recordId).sort();
  if (conflicting.length !== resolution.length || conflicting.some((id, index) => id !== resolution[index].recordId)) throw failed('person_correction_incomplete');
  const holders = new Set(state.rows.filter(row => (decided.has(row.recordId) ? decided.get(row.recordId) : row.trusted && !row.conflicting)).map(row => row.personId));
  if (holders.size > 1) throw failed('person_correction_spans_persons');
  const ids = state.persons.map(person => person.id);
  const entities = expectedOf(input, ids);
  const expected = new Map(entities.map(entity => [entity.id, entity.expected]));
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: ids[0]});
  const statements = prefix(gate, entities, authority, ids);
  // The causal proof, inside the batch: the conflict is still open, it is the generation the decision names, and this decision has not been consumed.
  statements.push(assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1) AND ' + CONFLICT_COUNT + '=? AND NOT ' + CORRECTION_STORED, [scheme, value, scheme, value, input.conflictGeneration, scheme, value, correctionId]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)=?', [scheme, value, conflicting.length]));
  statements.push(assertion(HISTORY_OK, [scheme, value]));
  for (const row of resolution) {
    statements.push(['UPDATE person_record_external_id SET conflicting=0,trusted=?,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND conflicting=1', [row.trusted ? 1 : 0, event, row.recordId, scheme, value]]);
  }
  statements.push(assertion('(SELECT COUNT(DISTINCT person_id) FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0)<=1', [scheme, value]));
  statements.push(['DELETE FROM person_key_claim WHERE scheme=? AND value=?', [scheme, value]]);
  if (authority.claims === 'enforce' && holders.size === 1) {
    const holder = [...holders][0];
    statements.push(['INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT scheme,value,MIN(person_id),? FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0 GROUP BY scheme,value HAVING COUNT(DISTINCT person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)', [expected.get(holder) + 1, scheme, value, scheme, value]]);
  }
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {correctionId, scheme, value, already: false, generation: input.conflictGeneration, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

export {MERGE_PERSON_CAP, MERGE_RECORD_CAP, SPLIT_GROUP_CAP};
