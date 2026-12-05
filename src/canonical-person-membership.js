// AIR-753 / ADR 0236 (Accepted) card S2. The DORMANT reversible membership writers of the Canonical Person: merge, split, key quarantine and the one causal correction command.
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs the Canonical Person schema of card S1 (migration 0058, applied only by card O1).
// It never writes the legacy `person_external_id`, `person_alias` or `film_person_credit`, never changes an authority marker and enforces a claim only while canonical_person_authority.claims is `enforce`.
//
// Merge and split change MEMBERSHIP, never data (decision 1). Every evidence row is keyed by its record_id and is never rewritten, copied or deleted: only the denormalized `person_id` copy follows the record,
// in the same fenced batch as the membership change. A merge retires the other Persons with `person_redirect`; a split mints a FRESH id (never a retired one) for each separated group.
//
// ONE IDENTITY DECISION. The writers do not take a basis on trust. They read the STORED evidence of the records involved (explicit key rows with trust, conflict and origin, a key a record id merely implies is
// NOT evidence; names; for `co_credit` the credits and the verified Films), run the single resolver `canonicalPersons` in its stored-evidence mode over exactly that, and refuse unless that decision joins
// the listed Persons into ONE human by the claimed basis (`person_merge_unproven`). The proof is not local: a key is quarantined as a WHOLE, a trusted key held outside the set is a join, and a co-credit is
// unique only if the decided record has exactly one partner across ALL its verified Film/role slots. So the neighbourhood is derived from the CANDIDATE evidence (every key of the decided records and, for co_credit and split, EVERY (Film, role) slot they are credited in), never from the
// links already accepted: the other holders are read by indexable row-value lookups (never the catalog), holders first, then the revision of each holding Person, then their evidence, so a legal evidence write
// after the revision read bumps it above the fenced value; the batch fences the EXACT holder tuples (a moved or replaced holder fails even with unchanged cardinality) and those revisions; a neighbourhood over the caps is refused (S3 prerequisite). The listed Persons' key rows are asserted exactly (trust, conflict, origin) and their
// revisions are fenced; alias and credit COUNTS are only a cheap secondary check, the revision is the fence. The verified state of EVERY candidate Film is asserted in the batch. The ledger keeps the digest of the actual EVIDENCE.
// Where each basis is validated:
//   same_key, external_bridge  the resolver, over the stored key rows and the other holders of those keys;
//   co_credit                  the resolver, over the stored credits, names, Film identities and the other credits of the same (Film, role);
//   owner                      NOT available. An owner decision is authenticated by the owner-review authority and stored in the Person-level fact tables of card S5; a writer cannot prove one before that
//                              exists, so `decisions` is refused with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed. The pure resolver still models owner decisions.
// A split regroups only the separated records, from their complete current evidence (keys including a conflict on a staying record or an outside Person, credits, other holders), and fails closed
// (`person_split_unproven`) when an outside record would join a separated one or the grouping changes once the other holders are read.
//
// One call is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js) and carries the commit-time proofs of src/canonical-person-store.js: the Film/Person marker is d1/open at the generation read, the
// `revision` of every Person it touches, the person authority generation and claims switch, no redirect, the caller's guards. A batch that proves false rolls back whole.
//
// Replay. A decision is identified by its stable id (`mergeId`, `splitId`, `correctionId`, the event of a quarantine). A consumed decision is never applied again, whatever the membership is by then; the replay is
// PROVEN in a batch that carries the marker, the authority assertion and the caller's guards and asserts the consumed decision's exact stored content (ledger row, every member row, or the byte-identical event),
// and writes nothing. A replay that carries a `receiptMark` is REFUSED (`person_decision_consumed`): a replay bumps no revision, so the receipt tail of S1 cannot settle, and a false success must not leave a
// receipt pending; the caller abandons that receipt as already consumed. A first application settles its receipt in the same batch (target: the survivor of a merge, the Person that was split, the lowest
// Person id a quarantine or a correction touches).
import {assertWritable, database, failed, many, one, readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {PERSON_STATEMENT_CAP, readPersonSchema} from './canonical-person-store.js';
import {canonicalPersons, filmVerified} from './domain/canonical-person.js';
import {KEY_ROWS_CAP, MEMBER_ROWS_PER_STATEMENT, MERGE_PERSON_CAP, MERGE_RECORD_CAP, SPLIT_GROUP_CAP, evidenceDigest, mintSplitPersonId, planFactScopes, planMerge, planSplit, stableJson} from './domain/canonical-person-membership.js';

export const MERGE_BASES = Object.freeze(['same_key', 'external_bridge', 'co_credit']);
export const CORRECTION_BASES = Object.freeze(['owner', 'evidence']);
const NAMED_ROWS_CAP = 12;
const CREDIT_ROWS_CAP = 400;
const ASSERT_BINDS = 80;
const PERSON_ID = /^person:.+/;
const KEY_SCHEMES = new Set(['tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person']);

const text = (value, max = 300) => { if (typeof value !== 'string' || !value || value.length > max) throw failed('film_person_invalid'); return value; };
const personId = value => { if (typeof value !== 'string' || !PERSON_ID.test(value) || value.length > 300) throw failed('film_person_invalid'); return value; };
const marks = list => list.map(() => '?').join(',');
const sortedUnique = values => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const assertion = (condition, params) => [fenced.assertSql(condition), params];
const chunks = (list, size) => { const out = []; for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size)); return out; };

async function readyAuthority(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  return schema;
}

// The commit-time proofs every call carries, a replay included.
function prefix(gate, entities, authority, ids) {
  const out = fenced.head(gate, entities);
  out.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)', [authority.generation, authority.claims]));
  if (ids.length) out.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(ids) + '))=? AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id IN (' + marks(ids) + '))', [...ids, ids.length, ...ids]));
  return out;
}

function guardsOf(input) {
  const out = [];
  for (const guard of input?.guards || []) {
    if (!guard || typeof guard.sql !== 'string' || !Array.isArray(guard.params) || guard.params.some(value => value === undefined)) throw failed('film_person_invalid');
    out.push(assertion(guard.sql, guard.params));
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

const latestMerge = async (db, ids) => {
  const row = await one(db, 'SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1', ids);
  return row ? row.merge_id : null;
};
const parentGuard = (ids, parent) => assertion('(SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1) IS ?', [...ids, parent]);

// The claims of every key a Person evidences, recomputed from the evidence (a pure function of it, decision 2). `revision` is the revision the Person has after this batch.
const CLAIMS_OF = 'INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT e.scheme,e.value,MIN(e.person_id),? FROM person_record_external_id e WHERE e.trusted=1 AND e.conflicting=0 '
  + 'AND EXISTS (SELECT 1 FROM person_record_external_id x WHERE x.scheme=e.scheme AND x.value=e.value AND x.person_id=?) GROUP BY e.scheme,e.value '
  + 'HAVING COUNT(DISTINCT e.person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id c WHERE c.scheme=e.scheme AND c.value=e.value AND c.conflicting=1)';
const CHILD_TABLES = Object.freeze(['person_record_external_id', 'person_record_alias', 'film_person_credit_record']);

async function personFacts(db, ids) {
  const out = [];
  for (const id of ids) {
    if (!(await one(db, 'SELECT id FROM person WHERE id=?', [id]))) throw failed('film_person_precondition');
    if (await one(db, 'SELECT 1 AS present FROM person_redirect WHERE from_id=?', [id])) throw failed('film_person_precondition');
    const records = await many(db, 'SELECT record_id,source FROM person_record WHERE person_id=? ORDER BY record_id', [id]);
    const keys = await many(db, 'SELECT DISTINCT scheme,value FROM person_record_external_id WHERE person_id=? AND trusted=1 AND conflicting=0 ORDER BY scheme,value', [id]);
    out.push({id, recordIds: records.map(row => row.record_id), keys});
  }
  return out;
}

// ---- the stored identity evidence and its in-batch fence ----

// The records of the Persons, their key rows (all of them: trust, conflict and origin), names and, for a co_credit decision, credits with the verified state of each Film.
async function readIdentity(db, ids, {withCredits = false} = {}) {
  const records = await many(db, 'SELECT record_id,person_id,source FROM person_record WHERE person_id IN (' + marks(ids) + ') ORDER BY record_id', ids);
  const keyRows = await many(db, 'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE person_id IN (' + marks(ids) + ') ORDER BY record_id,scheme,value', ids);
  if (keyRows.length > KEY_ROWS_CAP) throw failed('film_person_bounded');
  const aliases = await many(db, "SELECT record_id,value FROM person_record_alias WHERE person_id IN (" + marks(ids) + ") AND kind='name' ORDER BY record_id,value", ids);
  const aliasCount = Number((await one(db, 'SELECT COUNT(*) AS n FROM person_record_alias WHERE person_id IN (' + marks(ids) + ')', ids)).n);
  const creditCount = Number((await one(db, 'SELECT COUNT(*) AS n FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + ')', ids)).n);
  let credits = [];
  const films = [];
  if (withCredits) {
    if (creditCount > CREDIT_ROWS_CAP) throw failed('film_person_bounded');
    credits = await many(db, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + ') ORDER BY film_id,record_id,role', ids);
    for (const filmId of sortedUnique(credits.map(row => row.film_id))) {
      const external = await many(db, "SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','tmdb_tv') ORDER BY scheme,value", [filmId]);
      const film = await one(db, 'SELECT canonical_identity FROM film WHERE id=?', [filmId]);
      films.push({id: filmId, verified: filmVerified({externalIds: external.map(row => ({scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1})), canonicalIdentity: film?.canonical_identity ?? null})});
    }
  }
  const byRecord = new Map();
  for (const row of records) byRecord.set(row.record_id, {id: row.record_id, original: null, aliases: [], localization: null});
  for (const row of aliases) byRecord.get(row.record_id)?.aliases.push({kind: 'name', value: row.value});
  return {
    records, keyRows, aliasCount, creditCount, films,
    persons: [...byRecord.values()],
    externalIds: keyRows.map(row => ({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained})),
    credits: credits.map(row => ({filmId: row.film_id, personId: row.record_id, role: row.role})),
  };
}

const keyRowText = row => row.record_id + '\n' + row.scheme + '\n' + row.value + '\n' + row.trusted + row.conflicting + '\n' + row.obtained;

// The exact stored evidence, asserted inside the batch: every key row of the Persons with its trust, conflict and origin, and the number of key, alias and credit rows. A row that appeared, vanished or changed
// between the read and the commit (a new trusted row, a quarantine, a distrust) makes the whole batch fail.
function identityFence(ids, identity) {
  const out = [];
  out.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE person_id IN (' + marks(ids) + '))=? AND (SELECT COUNT(*) FROM person_record_alias WHERE person_id IN (' + marks(ids) + '))=? AND (SELECT COUNT(*) FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + '))=?',
    [...ids, identity.keyRows.length, ...ids, identity.aliasCount, ...ids, identity.creditCount]));
  for (const part of chunks(identity.keyRows.map(keyRowText), ASSERT_BINDS)) {
    out.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE person_id IN (' + marks(ids) + ') AND (record_id||char(10)||scheme||char(10)||value||char(10)||trusted||conflicting||char(10)||obtained) IN (' + marks(part) + '))=?', [...ids, ...part, part.length]));
  }
  return out;
}

// The member rows of a ledger decision, asserted exactly (for a replay).
function memberFence(mergeId, rows) {
  const out = [assertion('(SELECT COUNT(*) FROM person_merge_member WHERE merge_id=?)=?', [mergeId, rows.length])];
  for (const part of chunks(rows.map(row => row.record_id + '\n' + row.from_person_id + '\n' + row.to_person_id), ASSERT_BINDS)) {
    out.push(assertion("(SELECT COUNT(*) FROM person_merge_member WHERE merge_id=? AND (record_id||char(10)||from_person_id||char(10)||to_person_id) IN (" + marks(part) + '))=?', [mergeId, ...part, part.length]));
  }
  return out;
}

// The identity evidence OUTSIDE the decided records that a decision depends on. The proof is not local: a key is quarantined as a WHOLE (a conflicting row on a third Person invalidates a link between
// two others), a trusted key held by a record outside is a join the decision must not ignore, and a co-credit is unique only if the decided record has exactly one partner across ALL its verified Film/role
// slots. The neighbourhood is derived from the CANDIDATE evidence, never from the links already accepted: every (scheme, value) of every key row of the decided records and, for a co_credit decision or a
// split, EVERY (film_id, role) slot the decided records are credited in (also slots only one decided record holds: an outside partner there makes the link ambiguous). The other holders are read by
// indexable lookups driven from one JSON list (json_each joined on (scheme, value) and (film_id, role); never the catalog, never a scan). A neighbourhood that does not fit the caps is REFUSED
// (`film_person_bounded`): an incomplete proof is no proof, so a decision inside a densely credited cast is the explicit prerequisite of card S3, not a partial answer.
// What was read is pinned EXACTLY: the batch asserts the exact set of holder tuples (key or slot, record id, Person id), not only their number, and the revision of every holding Person; a holder that
// appeared, vanished, was replaced or moved to another Person (a legal merge or split) between the read and the commit fails the batch even when the cardinality is unchanged. The revisions are read after
// the holders and before the evidence, so the evidence read is never newer than the fence it is judged by. The verified/unverified state of EVERY candidate Film is asserted too, not only that of the Films
// of accepted links.
// A neighbour record that the resolver would JOIN to a decided record is never absorbed: a merge is then `person_merge_unproven` (the set is incomplete), a split `person_split_unproven`.
const NEIGHBOR_RECORDS_CAP = 24;
const NEIGHBOR_PERSONS_CAP = 12;
const PAIR_ROWS_CAP = 400;

const KEY_JOIN = "json_each(?) j JOIN person_record_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]')";
const SLOT_JOIN = "json_each(?) j JOIN film_person_credit_record c ON c.film_id=json_extract(j.value,'$[0]') AND c.role=json_extract(j.value,'$[1]')";

// scope: {column: 'person_id' | 'record_id', values: [...]} selects the decided records; outsideSql excludes them from the neighbours (it names the column `person_id` unqualified).
async function neighborEvidence(db, scope, outsideSql, outsideParams, {withSlots}) {
  const decided = scope.column + ' IN (' + marks(scope.values) + ')';
  const keys = await many(db, 'SELECT DISTINCT scheme,value FROM person_record_external_id WHERE ' + decided + ' ORDER BY scheme,value', scope.values);
  const slots = withSlots ? await many(db, 'SELECT DISTINCT film_id,role FROM film_person_credit_record WHERE ' + decided + ' ORDER BY film_id,role', scope.values) : [];
  if (keys.length > KEY_ROWS_CAP || slots.length > PAIR_ROWS_CAP) throw failed('film_person_bounded');
  const keyList = JSON.stringify(keys.map(row => [row.scheme, row.value]));
  const slotList = JSON.stringify(slots.map(row => [row.film_id, row.role]));
  const keyHolders = keys.length ? await many(db, 'SELECT DISTINCT e.scheme,e.value,e.record_id,e.person_id FROM ' + KEY_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'e.person_id') + ' ORDER BY e.scheme,e.value,e.record_id', [keyList, ...outsideParams]) : [];
  const slotHolders = slots.length ? await many(db, 'SELECT DISTINCT c.film_id,c.role,c.record_id,c.person_id FROM ' + SLOT_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'c.person_id') + ' ORDER BY c.film_id,c.role,c.record_id', [slotList, ...outsideParams]) : [];
  const recordIds = sortedUnique([...keyHolders.map(row => row.record_id), ...slotHolders.map(row => row.record_id)]);
  const personIds = sortedUnique([...keyHolders.map(row => row.person_id), ...slotHolders.map(row => row.person_id)]);
  if (recordIds.length > NEIGHBOR_RECORDS_CAP || personIds.length > NEIGHBOR_PERSONS_CAP) throw failed('film_person_bounded');
  // The revisions come AFTER the holders and BEFORE the evidence they fence.
  const revisions = [];
  for (const id of personIds) revisions.push({id, revision: Number((await one(db, "SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=?),0) AS revision", [id])).revision)});
  const persons = [], externalIds = [], credits = [];
  if (recordIds.length) {
    const own = await many(db, 'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE record_id IN (' + marks(recordIds) + ') ORDER BY record_id,scheme,value', recordIds);
    const aliases = await many(db, "SELECT record_id,value FROM person_record_alias WHERE record_id IN (" + marks(recordIds) + ") AND kind='name' ORDER BY record_id,value", recordIds);
    for (const id of recordIds) persons.push({id, original: null, aliases: aliases.filter(row => row.record_id === id).map(row => ({kind: 'name', value: row.value})), localization: null});
    for (const row of own) externalIds.push({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained});
    for (const row of slotHolders) credits.push({filmId: row.film_id, personId: row.record_id, role: row.role});
  }
  return {
    persons, externalIds, credits, revisions, personIds, keyList, slotList,
    keyTuples: JSON.stringify(keyHolders.map(row => [row.scheme, row.value, row.record_id, row.person_id])), keyCount: keyHolders.length,
    slotTuples: JSON.stringify(slotHolders.map(row => [row.film_id, row.role, row.record_id, row.person_id])), slotCount: slotHolders.length,
  };
}

// The exact holder set, asserted in the batch, in both directions: the outside rows of the keys and slots number exactly the tuples read AND every read tuple still exists, so a replaced or moved holder
// fails even when the total is unchanged; then the revision of every holding Person.
const outsideFence = (outsideSql, outsideParams, nb) => {
  const out = [];
  if (JSON.parse(nb.keyList).length) {
    out.push(assertion('(SELECT COUNT(*) FROM (SELECT DISTINCT e.scheme,e.value,e.record_id,e.person_id FROM ' + KEY_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'e.person_id') + '))=? AND '
      + "(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.scheme=json_extract(x.value,'$[0]') AND e.value=json_extract(x.value,'$[1]') AND e.record_id=json_extract(x.value,'$[2]') AND e.person_id=json_extract(x.value,'$[3]')))=?",
      [nb.keyList, ...outsideParams, nb.keyCount, nb.keyTuples, nb.keyCount]));
  }
  if (JSON.parse(nb.slotList).length) {
    out.push(assertion('(SELECT COUNT(*) FROM (SELECT DISTINCT c.film_id,c.role,c.record_id,c.person_id FROM ' + SLOT_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'c.person_id') + '))=? AND '
      + "(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.film_id=json_extract(x.value,'$[0]') AND c.role=json_extract(x.value,'$[1]') AND c.record_id=json_extract(x.value,'$[2]') AND c.person_id=json_extract(x.value,'$[3]')))=?",
      [nb.slotList, ...outsideParams, nb.slotCount, nb.slotTuples, nb.slotCount]));
  }
  if (nb.revisions.length) out.push(assertion("(SELECT COUNT(*) FROM json_each(?) v WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=json_extract(v.value,'$[0]')),0)=json_extract(v.value,'$[1]'))=?", [JSON.stringify(nb.revisions.map(item => [item.id, item.revision])), nb.revisions.length]));
  return out;
};

// The verified/unverified state of EVERY candidate Film is part of the proof (an unverified Film that becomes verified changes who is a co-credit partner), asserted in one statement.
const filmFence = films => {
  if (!films.length) return [];
  const verified = id => "NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=" + id + " AND scheme IN ('tmdb','tmdb_tv') AND trusted=1 AND conflicting=1) AND "
    + "((SELECT COUNT(DISTINCT scheme||':'||value) FROM film_external_id WHERE film_id=" + id + " AND scheme IN ('tmdb','tmdb_tv') AND trusted=1)=1 OR "
    + "((SELECT COUNT(DISTINCT scheme||':'||value) FROM film_external_id WHERE film_id=" + id + " AND scheme IN ('tmdb','tmdb_tv') AND trusted=1)=0 AND EXISTS (SELECT 1 FROM film WHERE id=" + id + " AND "
    + "((canonical_identity GLOB 'tmdb:[0-9]*' AND substr(canonical_identity,6) NOT GLOB '*[^0-9]*') OR (canonical_identity GLOB 'tmdb_tv:[0-9]*' AND substr(canonical_identity,9) NOT GLOB '*[^0-9]*')))))";
  const yes = films.filter(film => film.verified).map(film => film.id), no = films.filter(film => !film.verified).map(film => film.id);
  return [assertion('(SELECT COUNT(*) FROM json_each(?) v WHERE ' + verified('v.value') + ')=? AND (SELECT COUNT(*) FROM json_each(?) v WHERE ' + verified('v.value') + ')=0', [JSON.stringify(yes), yes.length, JSON.stringify(no)])];
};

const OWNER_UNAVAILABLE = 'person_owner_authority_unavailable';

// MERGE: the listed Persons become one. The survivor is deterministic (a trusted TMDB key, a Letterboxd key, the smallest id); the others are retired with a redirect and keep their ids resolvable.
// input: {mergeId (the stable identity of the decision), personIds (2 to MERGE_PERSON_CAP; more is refused with film_person_bounded, the S3 boundary), expectedRevisions: {personId: revision} for EVERY listed Person,
//         basis: same_key|external_bridge|co_credit, guards?, at, receiptMark?}
// There is no owner basis and no `decisions` input: an owner decision is authenticated by the owner-review authority, which stores it in the Person-level fact tables of card S5. Until that exists a
// writer cannot prove one, so any `decisions` is refused with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed. The pure resolver still models owner decisions.
// Refused: `person_merge_unproven` (the stored evidence, together with the other holders of the keys and credits it stands on, does not make exactly the listed Persons one human by that basis),
// `film_person_precondition` (a Person is a redirect, or the stored evidence, its neighbours or the history of the set changed since the read), `film_person_revision_conflict` (a lost revision race),
// `person_merge_id_reused` (the id names a different command), `person_decision_consumed` (a replay carrying a receipt).
export async function mergePersons(env, input) {
  const mergeId = text(input?.mergeId, 200), at = text(input?.at, 32);
  const basis = input?.basis;
  if (!MERGE_BASES.includes(basis) || !Array.isArray(input.personIds)) throw failed('film_person_invalid');
  if (input.decisions !== undefined) throw failed(OWNER_UNAVAILABLE);
  const ids = sortedUnique(input.personIds.map(personId));
  if (ids.length !== input.personIds.length) throw failed('film_person_invalid');
  const guards = guardsOf(input);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const stored = await one(db, 'SELECT kind,basis,survivor_person_id FROM person_merge WHERE merge_id=?', [mergeId]);
  if (stored) {
    const rows = await many(db, 'SELECT record_id,from_person_id,to_person_id FROM person_merge_member WHERE merge_id=? ORDER BY record_id', [mergeId]);
    const involved = sortedUnique([stored.survivor_person_id, ...rows.map(row => row.from_person_id)]);
    // The identity of the COMMAND is its stable id, kind, basis, the listed Persons and the durable member rows; the ledger digest is the evidence it was decided on and is not re-derived on a replay.
    if (stored.kind !== 'merge' || stored.basis !== basis || involved.length !== ids.length || involved.some((id, index) => id !== ids[index])) throw failed('person_merge_id_reused');
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards);
    statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND basis=? AND survivor_person_id=?)", [mergeId, basis, stored.survivor_person_id]), ...memberFence(mergeId, rows));
    await commit(env, gate, statements, [], []);
    return {mergeId, survivor: stored.survivor_person_id, already: true};
  }
  const entities = expectedOf(input, ids);
  const facts = await personFacts(db, ids);
  const plan = planMerge({persons: facts});
  if (!plan.ok) throw failed(plan.reason === 'bounded' ? 'film_person_bounded' : 'film_person_invalid');
  const survivor = plan.survivor;
  // THE IDENTITY DECISION: the single resolver over the stored evidence of exactly these Persons (implied keys are not evidence) together with the other holders of every key they hold and every
  // candidate credit they share (the neighbourhood is derived from the candidate evidence, not from accepted links); the set must come out as exactly one human.
  const identity = await readIdentity(db, ids, {withCredits: basis === 'co_credit'});
  const recordIds = facts.flatMap(item => item.recordIds);
  const setRecords = new Set(recordIds);
  const resolve = nb => canonicalPersons({persons: [...identity.persons, ...(nb ? nb.persons : [])], externalIds: [...identity.externalIds, ...(nb ? nb.externalIds : [])], credits: [...identity.credits, ...(nb ? nb.credits : [])], films: identity.films, decisions: [], impliedKeys: false});
  const humanOf = model => {
    const humans = new Set(recordIds.map(id => model.humanOf[id] ?? null));
    return humans.size === 1 && !humans.has(null) ? model.humans.find(item => item.id === [...humans][0]) : null;
  };
  const outsideSql = 'person_id NOT IN (' + marks(ids) + ')';
  const nb = await neighborEvidence(db, {column: 'person_id', values: ids}, outsideSql, ids, {withSlots: basis === 'co_credit'});
  const human = humanOf(resolve(nb));
  if (!human || human.memberIds.some(id => !setRecords.has(id)) || !human.links.some(link => link.basis === basis)) throw failed('person_merge_unproven');
  const parent = await latestMerge(db, ids);
  // The ledger keeps the EVIDENCE digest (ADR 0236 decision 1): the basis, the listed Persons, the links the resolver found, every outside row and credit it was judged against and the Films it stood on.
  const digest = await evidenceDigest({kind: 'merge', basis, personIds: ids, survivor, links: human.links, keyRows: identity.externalIds, outsideKeys: nb.externalIds, outsideCredits: nb.credits, films: identity.films, holders: [nb.keyTuples, nb.slotTuples], revisions: nb.revisions});
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: survivor});
  const expected = new Map(entities.map(entity => [entity.id, entity.expected]));
  const moving = plan.moving;
  const losers = plan.retired;
  const statements = prefix(gate, entities, authority, ids);
  statements.push(parentGuard(ids, parent), ...guards, ...identityFence(ids, identity), ...outsideFence(outsideSql, ids, nb), ...filmFence(identity.films));
  statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record_external_id a JOIN person_record_external_id b ON a.scheme=b.scheme AND a.value<>b.value WHERE a.person_id IN (' + marks(ids) + ') AND b.person_id IN (' + marks(ids) + ') AND a.trusted=1 AND a.conflicting=0 AND b.trusted=1 AND b.conflicting=0)', [...ids, ...ids]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id IN (' + marks(ids) + '))=?', [...ids, recordIds.length]));
  for (const part of chunks(moving, ASSERT_BINDS)) statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE (record_id||char(10)||person_id) IN (' + marks(part) + '))=?', [...part.map(item => item.recordId + '\n' + item.from), part.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [mergeId, parent, 'merge', survivor, basis, digest, at]]);
  for (const part of chunks(moving, MEMBER_ROWS_PER_STATEMENT)) statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) VALUES ' + part.map(() => '(?,?,?,?)').join(','), part.flatMap(item => [mergeId, item.recordId, item.from, survivor])]);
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
  return {mergeId, survivor, retired: losers, moved: moving.map(item => item.recordId), links: human.links, revisions: Object.fromEntries(ids.map(id => [id, expected.get(id) + 1])), already: false};
}

// SPLIT: records leave a Person. Each separated group becomes a NEW Person with a fresh id (never a retired one); the remaining records stay with the original, which keeps its id and its redirects.
// The separated records are regrouped by the single resolver from their COMPLETE current evidence: key rows (a key conflicting anywhere, on a staying record or a Person outside the split, is quarantined
// for the whole key), credits on verified Films (co_credit) and the other holders of the keys and credits those links stand on; two separated records that are still one human stay together. Each
// record carries all of its own aliases, ids, credits, ordinals and portrait evidence with it, including rows imported after the merge, because they were written against its record_id.
// input: {splitId (the stable identity of the decision), personId, expectedRevision, separate: [recordId...], guards?, reverts?: mergeId, facts?: [{factId, kind, scope: [recordId...]}], at, receiptMark?}
// No `decisions` (see mergePersons: `person_owner_authority_unavailable`). Person-level facts keep their scope: a fact wholly inside one resulting Person goes with it, a fact spanning several is transferred
// to none (planFactScopes); the returned `scopes` is that plan, which the writers of the Person state (card S5) apply. A trusted key shared between a leaving and a staying record refuses the split: the key
// must be quarantined first (decision 2). A Person above MERGE_RECORD_CAP records has no continuation here: it is the explicit prerequisite of card S3 (offline reconciliation), never truncated.
export async function splitPerson(env, input) {
  const splitId = text(input?.splitId, 200), at = text(input?.at, 32), person = personId(input?.personId);
  if (!Array.isArray(input.separate) || !input.separate.length) throw failed('film_person_invalid');
  if (input.decisions !== undefined) throw failed(OWNER_UNAVAILABLE);
  const separate = sortedUnique(input.separate.map(personId));
  const guards = guardsOf(input);
  const reverts = input.reverts === undefined ? null : text(input.reverts, 200);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const stored = await one(db, 'SELECT kind,survivor_person_id FROM person_merge WHERE merge_id=?', [splitId]);
  if (stored) {
    const rows = await many(db, 'SELECT record_id,from_person_id,to_person_id FROM person_merge_member WHERE merge_id=? ORDER BY record_id', [splitId]);
    const reverted = await one(db, 'SELECT merge_id FROM person_merge WHERE reverted_by=?', [splitId]);
    const movedIds = rows.map(row => row.record_id);
    if (stored.kind !== 'split' || stored.survivor_person_id !== person || movedIds.length !== separate.length || movedIds.some((id, index) => id !== separate[index]) || (reverted ? reverted.merge_id : null) !== reverts) throw failed('person_merge_id_reused');
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards);
    statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='split' AND survivor_person_id=?)", [splitId, person]), ...memberFence(splitId, rows));
    if (reverts !== null) statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [reverts, splitId]));
    await commit(env, gate, statements, [], []);
    return {splitId, personId: person, already: true};
  }
  const expectedRevision = fenced.revisionOf(input.expectedRevision);
  const [facts] = await personFacts(db, [person]);
  if (facts.recordIds.length > MERGE_RECORD_CAP) throw failed('film_person_bounded');
  const identity = await readIdentity(db, [person], {withCredits: true});
  const base = {personId: person, recordIds: facts.recordIds, separate, persons: identity.persons, externalIds: identity.externalIds, credits: identity.credits, films: identity.films};
  // The neighbourhood of the SEPARATED records (all their keys and candidate credits), then one resolver pass over their complete evidence.
  const outsideSql = 'person_id <> ?';
  const nb = await neighborEvidence(db, {column: 'record_id', values: separate}, outsideSql, [person], {withSlots: true});
  const plan = planSplit({...base, neighborPersons: nb.persons, neighborExternalIds: nb.externalIds, neighborCredits: nb.credits});
  if (!plan.ok) throw failed(plan.reason === 'shared_trusted_key' ? 'person_split_shared_key' : plan.reason === 'neighbor_joined' ? 'person_split_unproven' : 'film_person_invalid');
  if (plan.groups.length > SPLIT_GROUP_CAP) throw failed('film_person_bounded');
  const groups = [];
  for (const recordIds of plan.groups) groups.push({personId: await mintSplitPersonId({splitId, recordIds}), recordIds});
  const created = groups.map(group => group.personId);
  const entities = [{kind: 'person', id: person, expected: expectedRevision}, ...created.map(id => ({kind: 'person', id, expected: 0}))];
  const parent = await latestMerge(db, [person]);
  const digest = await evidenceDigest({kind: 'split', personId: person, separate, reverts, groups: groups.map(group => group.recordIds), staying: plan.staying, links: plan.links, keyRows: identity.externalIds, outsideKeys: nb.externalIds, outsideCredits: nb.credits, films: identity.films, holders: [nb.keyTuples, nb.slotTuples], revisions: nb.revisions});
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: person});
  const all = [person, ...created];
  const moving = groups.flatMap(group => group.recordIds.map(recordId => ({recordId, to: group.personId})));
  const statements = fenced.head(gate, entities);
  statements.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)', [authority.generation, authority.claims]));
  statements.push(assertion('EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id IN (' + marks(all) + '))', [person, ...all]));
  statements.push(parentGuard([person], parent), ...guards, ...identityFence([person], identity), ...outsideFence(outsideSql, [person], nb), ...filmFence(identity.films));
  if (reverts !== null) statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND reverted_by IS NULL AND survivor_person_id=?)", [reverts, person]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=?)=?', [person, facts.recordIds.length]));
  for (const part of chunks(moving, ASSERT_BINDS)) statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=? AND record_id IN (' + marks(part) + '))=?', [person, ...part.map(item => item.recordId), part.length]));
  for (const group of groups) statements.push(['INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,1,?) ON CONFLICT(id) DO NOTHING', [group.personId, group.personId, at]]);
  statements.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(created) + ') AND role_id=id)=?', [...created, created.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [splitId, parent, 'split', person, 'split', digest, at]]);
  for (const part of chunks(moving, MEMBER_ROWS_PER_STATEMENT)) statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) VALUES ' + part.map(() => '(?,?,?,?)').join(','), part.flatMap(item => [splitId, item.recordId, person, item.to])]);
  if (reverts !== null) {
    statements.push(['UPDATE person_merge SET reverted_by=? WHERE merge_id=? AND reverted_by IS NULL', [splitId, reverts]]);
    statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [reverts, splitId]));
  }
  statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);
  for (const group of groups) {
    statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE record_id IN (' + marks(group.recordIds) + ')', [group.personId, at, ...group.recordIds]]);
    for (const table of CHILD_TABLES) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE record_id IN (' + marks(group.recordIds) + ')', [group.personId, ...group.recordIds]]);
  }
  statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record_external_id a JOIN person_record_external_id b ON a.scheme=b.scheme AND a.value=b.value AND a.person_id<>b.person_id WHERE a.person_id IN (' + marks(all) + ') AND b.person_id IN (' + marks(all) + ') AND a.trusted=1 AND a.conflicting=0 AND b.trusted=1 AND b.conflicting=0 AND NOT EXISTS (SELECT 1 FROM person_record_external_id c WHERE c.scheme=a.scheme AND c.value=a.value AND c.conflicting=1))', [...all, ...all]));
  if (authority.claims === 'enforce') for (const id of all) statements.push([CLAIMS_OF, [id === person ? expectedRevision + 1 : 1, id]]);
  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);
  await commit(env, gate, statements, entities, tail);
  const after = [{personId: person, recordIds: plan.staying}, ...groups];
  return {splitId, personId: person, created: groups, staying: plan.staying, scopes: planFactScopes({facts: input.facts, groups: after}), revisions: {[person]: expectedRevision + 1, ...Object.fromEntries(created.map(id => [id, 1]))}, already: false};
}

// The conflict state of one key, read-only: its generation (the number of (record, conflict event) pairs ever recorded for it, monotonic: the same observation first delivered to another record is a new pair), whether a conflict is open, the evidence rows, the corrections already
// consumed and the Persons (with their revisions) a command on the key must fence. Events are stored in canonical text, so the count here and the SQL proof in the batch are the same count.
export async function readKeyConflict(env, scheme, value) {
  if (!KEY_SCHEMES.has(scheme)) throw failed('film_person_invalid');
  text(value, 200);
  const db = database(env);
  const rows = await many(db, 'SELECT record_id,person_id,trusted,conflicting,provenance_json FROM person_record_external_id WHERE scheme=? AND value=? ORDER BY record_id', [scheme, value]);
  // The generation counts (record, conflict event) PAIRS, not distinct payloads: the same observation first delivered to another record is a new conflict on that record.
  let generation = 0;
  const corrections = new Map();
  for (const row of rows) {
    let events = [];
    try { events = JSON.parse(row.provenance_json || '{}').events || []; } catch { events = []; }
    const seen = new Set();
    for (const event of events) {
      if (event?.type === 'conflict') seen.add(stableJson(event));
      if (event?.type === 'correction' && typeof event.correctionId === 'string') corrections.set(event.correctionId, stableJson(event));
    }
    generation += seen.size;
  }
  const personIds = sortedUnique(rows.map(row => row.person_id));
  const persons = [];
  for (const id of personIds) {
    const revision = await one(db, "SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=?),0) AS revision", [id]);
    persons.push({id, revision: Number(revision.revision)});
  }
  return {scheme, value, generation, open: rows.some(row => row.conflicting === 1), rows: rows.map(row => ({recordId: row.record_id, personId: row.person_id, trusted: row.trusted === 1, conflicting: row.conflicting === 1})), corrections: [...corrections.keys()].sort(), persons};
}

const CONFLICT_COUNT = "(SELECT COUNT(*) FROM person_record_external_id r, json_each(r.provenance_json,'$.events') e WHERE r.scheme=? AND r.value=? AND json_extract(e.value,'$.type')='conflict')";
const CORRECTION_STORED = "EXISTS (SELECT 1 FROM person_record_external_id r, json_each(r.provenance_json,'$.events') e WHERE r.scheme=? AND r.value=? AND json_extract(e.value,'$.type')='correction' AND json_extract(e.value,'$.correctionId')=?)";
const CORRECTION_EVENT_STORED = "EXISTS (SELECT 1 FROM person_record_external_id r, json_each(r.provenance_json,'$.events') e WHERE r.scheme=? AND r.value=? AND e.value=json(?))";
const HISTORY_OK = "NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND (provenance_json IS NULL OR json_valid(provenance_json)=0 OR json_type(provenance_json,'$.events') IS NOT 'array'))";
const EVENT_STORED = "EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";
const rowText = row => row.recordId + '\n' + row.personId + '\n' + (row.trusted ? 1 : 0) + '\n' + (row.conflicting ? 1 : 0);
// The exact evidence of one key (every row with its Person, trust and conflict state), asserted inside the batch: a row of a new Person, a vanished row or a changed flag fails the batch.
function keyFence(scheme, value, rows) {
  const out = [assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE scheme=? AND value=?)=?', [scheme, value, rows.length])];
  for (const part of chunks(rows.map(rowText), ASSERT_BINDS)) out.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE scheme=? AND value=? AND (record_id||char(10)||person_id||char(10)||trusted||char(10)||conflicting) IN (' + marks(part) + '))=?', [scheme, value, ...part, part.length]));
  return out;
}

// QUARANTINE: the owner said `different` between records that share a trusted key (decision 2), or a source disagreed. The key is marked conflicting on the NAMED competing rows only, in ONE fenced batch across all
// the Persons holding them: the claim is removed, the records stay where they are, the corroborating rows elsewhere are untouched and can never re-claim the key. The event is stored in canonical text, so a
// redelivery of the same source observation (whatever the execution time, revision or key order of its provenance) is a no-op and counts once in the key's generation.
// input: {scheme, value, recordIds, source, observedAt (the SOURCE's time), provenance?, expectedRevisions (every Person holding a named row), at, receiptMark?}
export async function quarantineKey(env, input) {
  const scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32);
  if (!KEY_SCHEMES.has(scheme) || !Array.isArray(input.recordIds) || !input.recordIds.length || input.recordIds.length > NAMED_ROWS_CAP) throw failed('film_person_invalid');
  const recordIds = sortedUnique(input.recordIds.map(personId));
  const event = stableJson({type: 'conflict', source: text(input.source, 64), obtained: 'owner', observedAt: text(input.observedAt, 32), trusted: 0, provenance: input.provenance === undefined ? null : input.provenance});
  const guards = guardsOf(input);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const rows = await many(db, 'SELECT record_id,person_id,provenance_json FROM person_record_external_id WHERE scheme=? AND value=? AND record_id IN (' + marks(recordIds) + ') ORDER BY record_id', [scheme, value, ...recordIds]);
  if (rows.length !== recordIds.length) throw failed('film_person_precondition');
  const storedEvery = rows.every(row => { try { return (JSON.parse(row.provenance_json || '{}').events || []).some(item => stableJson(item) === event); } catch { return false; } });
  if (storedEvery) {
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards);
    for (const id of recordIds) statements.push(assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND ' + EVENT_STORED + ')', [id, scheme, value, event]));
    await commit(env, gate, statements, [], []);
    return {scheme, value, already: true};
  }
  const state = await readKeyConflict(env, scheme, value);
  if (state.rows.length > KEY_ROWS_CAP) throw failed('film_person_bounded');
  const ids = sortedUnique(rows.map(row => row.person_id));
  const entities = expectedOf(input, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: ids[0]});
  const statements = prefix(gate, entities, authority, ids);
  statements.push(...guards, ...keyFence(scheme, value, state.rows));
  statements.push(assertion(HISTORY_OK, [scheme, value]));
  for (const id of recordIds) statements.push(['UPDATE person_record_external_id SET conflicting=1,trusted=0,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND NOT ' + EVENT_STORED, [event, id, scheme, value, event]]);
  statements.push(['DELETE FROM person_key_claim WHERE scheme=? AND value=?', [scheme, value]]);
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {scheme, value, already: false, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

// THE CAUSAL CORRECTION COMMAND (AIR-753 acceptance from the S1 review): the only way a quarantined key regains trust. S1 stores the conflict and its evidence and never clears it; this command does, and only when
// the decision is:
//   - stable: `correctionId` is the identity of the DECISION (an owner review, a verified source observation), never of an invocation: `at`, the revision and the retry do not enter it. A correction already consumed
//     is a replay and never applies again, even while a LATER conflict on the same key is open. The same id with other content is `person_correction_id_reused`;
//   - causal: bound to the CURRENT conflict by `conflictGeneration` (readKeyConflict) and to the EXACT evidence of the key: the batch asserts that the conflict is open, that the generation is that number (events are
//     stored in canonical text, so the SQL pair count is the JavaScript pair count), that the decision is not consumed and that every row of the key (including a row of a Person admitted after the plan) is the row the plan read.
//     A correction first delivered after a newer conflict opened is `person_correction_stale` and writes nothing;
//   - complete: it names every row of the key that is conflicting and says, per row, whether that record's key is trusted again; trusted rows may span ONE Person only;
//   - lossless: the decision is appended to the history of each row it resolves; the conflict event stays. The claim is then DERIVED from the committed evidence in the same batch, whatever holder it has.
// input: {correctionId, scheme, value, conflictGeneration, basis: owner|evidence, observedAt (the decision's own time), rows: [{recordId, trusted}], reason?, expectedRevisions (every Person holding a row of the key), at, receiptMark?}
export async function correctKeyConflict(env, input) {
  const correctionId = text(input?.correctionId, 200), scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32);
  if (!KEY_SCHEMES.has(scheme) || !CORRECTION_BASES.includes(input.basis) || !Number.isInteger(input.conflictGeneration) || input.conflictGeneration < 1) throw failed('film_person_invalid');
  if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > NAMED_ROWS_CAP) throw failed('film_person_invalid');
  const decided = new Map();
  for (const row of input.rows) {
    if (!row || typeof row.trusted !== 'boolean') throw failed('film_person_invalid');
    const id = personId(row.recordId);
    if (decided.has(id)) throw failed('film_person_invalid');
    decided.set(id, row.trusted);
  }
  const resolution = [...decided.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([recordId, trusted]) => ({recordId, trusted}));
  const event = stableJson({type: 'correction', correctionId, conflictGeneration: input.conflictGeneration, basis: input.basis, observedAt: text(input.observedAt, 32), rows: resolution, reason: input.reason === undefined ? null : input.reason});
  const guards = guardsOf(input);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const state = await readKeyConflict(env, scheme, value);
  if (state.corrections.includes(correctionId)) {
    // Consumed already. Only the byte-identical decision is a replay; the id is never reused for another one.
    const rows = await many(db, 'SELECT provenance_json FROM person_record_external_id WHERE scheme=? AND value=?', [scheme, value]);
    const same = rows.some(row => { try { return (JSON.parse(row.provenance_json || '{}').events || []).some(item => item?.type === 'correction' && item.correctionId === correctionId && stableJson(item) === event); } catch { return false; } });
    if (!same) throw failed('person_correction_id_reused');
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards, assertion(CORRECTION_EVENT_STORED, [scheme, value, event]));
    await commit(env, gate, statements, [], []);
    return {correctionId, scheme, value, already: true};
  }
  if (!state.open || state.generation !== input.conflictGeneration) throw failed('person_correction_stale');
  if (state.rows.length > KEY_ROWS_CAP) throw failed('film_person_bounded');
  const conflicting = state.rows.filter(row => row.conflicting).map(row => row.recordId).sort();
  if (conflicting.length !== resolution.length || conflicting.some((id, index) => id !== resolution[index].recordId)) throw failed('person_correction_incomplete');
  const holders = new Set(state.rows.filter(row => (decided.has(row.recordId) ? decided.get(row.recordId) : row.trusted && !row.conflicting)).map(row => row.personId));
  if (holders.size > 1) throw failed('person_correction_spans_persons');
  const ids = state.persons.map(person => person.id);
  const entities = expectedOf(input, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: ids[0]});
  const statements = prefix(gate, entities, authority, ids);
  // The causal proof, inside the batch: the exact evidence of the key, the conflict still open, the generation the decision names, this decision not consumed.
  statements.push(...guards, ...keyFence(scheme, value, state.rows));
  statements.push(assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1) AND ' + CONFLICT_COUNT + '=? AND NOT ' + CORRECTION_STORED, [scheme, value, scheme, value, input.conflictGeneration, scheme, value, correctionId]));
  statements.push(assertion(HISTORY_OK, [scheme, value]));
  for (const row of resolution) statements.push(['UPDATE person_record_external_id SET conflicting=0,trusted=?,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND conflicting=1', [row.trusted ? 1 : 0, event, row.recordId, scheme, value]]);
  statements.push(assertion('(SELECT COUNT(DISTINCT person_id) FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0)<=1', [scheme, value]));
  statements.push(['DELETE FROM person_key_claim WHERE scheme=? AND value=?', [scheme, value]]);
  // The claim is DERIVED from the committed evidence (no plan-time holder is assumed); the key evidence was fenced, so its holder is one of the Persons bumped below.
  if (authority.claims === 'enforce') {
    statements.push(['INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT h.scheme,h.value,h.pid,COALESCE(r.revision,0)+1 FROM (SELECT scheme,value,MIN(person_id) AS pid FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0 GROUP BY scheme,value HAVING COUNT(DISTINCT person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)) h LEFT JOIN canonical_revision r ON r.kind=\'person\' AND r.id=h.pid', [scheme, value, scheme, value]]);
  }
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {correctionId, scheme, value, already: false, generation: input.conflictGeneration, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

export {KEY_ROWS_CAP, MERGE_PERSON_CAP, MERGE_RECORD_CAP, SPLIT_GROUP_CAP};
