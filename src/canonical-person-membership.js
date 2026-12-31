// AIR-753 / ADR 0236 (Accepted) card S2. The DORMANT reversible membership writers of the Canonical Person: merge, split and the per-row rejection of a bridge assertion (ADR 0242: no whole-key quarantine, no correction generation).
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs the Canonical Person schema of card S1 (migration 0058, applied only by card O1).
// It never writes the legacy `person_external_id`, `person_alias` or `film_person_credit`, never changes an authority marker and derives the claim shadow, native first (ADR 0242), in the same fenced batch.
//
// Merge and split change MEMBERSHIP, never data (decision 1). Every evidence row is keyed by its record_id and is never rewritten, copied or deleted: only the denormalized `person_id` copy follows the record,
// in the same fenced batch as the membership change. A merge retires the other Persons with `person_redirect`; a split mints a FRESH id (never a retired one) for each separated group.
//
// ONE IDENTITY DECISION. The writers do not take a basis on trust. They read the STORED evidence of the records involved (explicit key rows with trust, conflict and origin, the native key of a record id, which is always evidence;
// names; for `co_credit` the credits and the verified Films), run the single resolver `canonicalPersons` in its stored-evidence mode over exactly that, and refuse unless that decision joins
// the listed Persons into ONE human by the claimed basis (`person_merge_unproven`). The proof is not local: a native key resolves to the human holding its native records (a bridge row cannot veto it), a trusted key held outside the set is a join, and a co-credit is
// unique only if the decided record has exactly one partner across ALL its verified Film/role slots. So the neighbourhood is derived from the CANDIDATE evidence (every key of the decided records and, for co_credit and split, EVERY (Film, role) slot they are credited in), never from the
// links already accepted: the other holders are read by indexable row-value lookups (never the catalog), holders first, then the revision of each holding Person, then their evidence, so a legal evidence write
// after the revision read bumps it above the fenced value; the batch fences the EXACT holder tuples (a moved or replaced holder fails even with unchanged cardinality) and those revisions; a neighbourhood over the caps is refused (S3 prerequisite). The listed Persons' key rows are asserted exactly (trust, conflict, origin) and their
// revisions are fenced; alias and credit COUNTS are only a cheap secondary check, the revision is the fence. The verified state of EVERY candidate Film is asserted in the batch. The ledger keeps the digest of the actual EVIDENCE.
// Where each basis is validated:
//   same_key, external_bridge  the resolver, over the stored key rows and the other holders of those keys;
//   co_credit                  the resolver, over the stored credits, names, Film identities and the other credits of the same (Film, role);
//   owner                      the resolver, over the owner `same` decisions the owner-review authority STORED (a consistent, generation-pinned snapshot; a stored link that leaves the decided set refuses the command
//                              never over caller input: `decisions` is refused with `person_owner_authority_unavailable` whatever basis is claimed (src/canonical-person-owner.js).
// A split regroups only the separated records, from their complete current evidence (keys, credits, other holders; a rejected bridge row links nothing), and fails closed
// (`person_split_unproven`) when an outside record would join a separated one or the grouping changes once the other holders are read.
//
// One call is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js) and carries the commit-time proofs of src/canonical-person-store.js: the Film/Person marker is d1/open at the generation read, the
// `revision` of every Person it touches, the person authority generation and mode, no redirect, the caller's guards. A batch that proves false rolls back whole.
//
// Replay. A decision is identified by its stable id (`mergeId`, `splitId`, the event of a row rejection). A consumed decision is never applied again, whatever the membership is by then; the replay is
// PROVEN in a batch that carries the marker, the authority assertion and the caller's guards and asserts the consumed decision's exact stored content (ledger row, every member row, or the byte-identical event),
// and writes nothing. A replay that carries a `receiptMark` is REFUSED (`person_decision_consumed`): a replay bumps no revision, so the receipt tail of S1 cannot settle, and a false success must not leave a
// receipt pending; the caller abandons that receipt as already consumed. A first application settles its receipt in the same batch (target: the survivor of a merge, the Person that was split, the
// Person that holds the rejected row).
import {assertWritable, database, failed, many, one, readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {planPersonSearchMaintenance} from './person-search-index-writer.js';
import {KEY_JOIN, SPLIT_RECORDS, nativeRecordIds, readNamesakes, readRussianMatches, readSameFilmFacts} from './person-same-film-facts.js';
import {PERSON_STATEMENT_CAP, claimStatements, claimsOfKeys, isNativeRow, keyParamsOf, keysOfPersonsSql, movingCreditFilmStatements, movingCreditFilms, nativeKeyOf, readPersonSchema} from './canonical-person-store.js';
import {canonicalPersons, filmVerified} from './domain/canonical-person.js';
import {OWNER_UNAVAILABLE as OWNER_AUTHORITY_UNAVAILABLE, ownerDecision, ownerIncident, ownerSnapshotStatements, readOwnerPersonSnapshot} from './canonical-person-owner.js';
import {AUTO_NAME_MASK, MERGE_PERSON_CAP, PERSON_NAMESAKE_CAP, SPLIT_GROUP_CAP, connectedStep, evidenceDigest, judgeSameFilmName, mintSplitPersonId, planFactScopes, planMerge, planSplit, stableJson} from './domain/canonical-person-membership.js';

export const MERGE_BASES = Object.freeze(['same_key', 'external_bridge', 'co_credit']);
// `owner` is not a basis a caller can claim on its own word: it is accepted only when the owner-review authority STORED an owner `same` between the decided records (src/canonical-person-owner.js).
export const OWNER_MERGE_BASIS = 'owner';
const PERSON_ID = /^person:.+/;
const KEY_SCHEMES = new Set(['tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person']);

const text = (value, max = 300) => { if (typeof value !== 'string' || !value || value.length > max) throw failed('film_person_invalid'); return value; };
const personId = value => { if (typeof value !== 'string' || !PERSON_ID.test(value) || value.length > 300) throw failed('film_person_invalid'); return value; };
const marks = list => list.map(() => '?').join(',');
const sortedUnique = values => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const assertion = (condition, params) => [fenced.assertSql(condition), params];
const boundedJson = value => { const json = JSON.stringify(value); if (json.length > NEIGHBOR_PARAM_BYTES_CAP) throw failed('film_person_bounded'); return json; };
const chunks = (list, size) => { const out = []; for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size)); return out; };

async function readyAuthority(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  return schema;
}

// The commit-time proofs every call carries, a replay included.
function prefix(gate, entities, authority, ids) {
  const out = fenced.head(gate, entities);
  out.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND mode=?)', [authority.generation, authority.mode]));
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

async function commit(env, gate, statements, entities, tail, classify = [], index = []) {
  if (statements.length > PERSON_STATEMENT_CAP) throw failed('film_person_bounded');
  try { await fenced.commit(env, gate, statements, [...entities, ...classify], tail, index, PERSON_STATEMENT_CAP); } catch (error) { throw errorOf(error); }
}

// AIR-982 S2 (ADR 0270 decision 3): the search units of EVERY Person whose records a merge or split moves are rewritten in the same fenced batch. A merge keeps the survivor's unit over the union of the records and removes
// the unit of each retired Person (it holds no record and resolves through its redirect); a split rewrites the unit of the Person that stays and writes the units of the new Persons. The records travel with their name rows,
// so the delta is the move alone; the seam's input fence proves the resulting images inside the batch. `null` (nothing added) while the staged index tables are absent.
async function planMembershipSearchIndex(db, personIds, moves) {
  return planPersonSearchMaintenance(db, {assertSql: fenced.assertSql, personIds, apply: world => { for (const [holder, recordIds] of moves) world.move(recordIds, holder); }});
}

const latestMerge = async (db, ids) => {
  const row = await one(db, 'SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1', ids);
  return row ? row.merge_id : null;
};
const parentGuard = (ids, parent) => assertion('(SELECT merge_id FROM person_merge WHERE survivor_person_id IN (' + marks(ids) + ') ORDER BY seq DESC LIMIT 1) IS ?', [...ids, parent]);

// The claims of every key a Person evidences, recomputed from the evidence (a pure function of it, decision 2). `revision` is the revision the Person has after this batch.
// The claims of every key a set of Persons touches (their evidence keys and the native keys of their records) are re-derived by claimsOfKeys of the store: native first, the holder's own revision, unchanged claims left alone.
const CHILD_TABLES = Object.freeze(['person_record_external_id', 'person_record_alias', 'film_person_credit_record']);
// AIR-757: the portrait source rows are membership child rows too (their denormalized person_id follows the record), but the table is staged
// schema: a database without it is the proven inert state and merge/split simply have no portrait copy to move. One existence probe per
// membership decision (these writers already read the whole neighbourhood), read ONCE and reused for every group of the decision. A SUCCESSFUL
// absence (the probe answered: no table) is the inert state; an UNREADABLE probe is not absence - it propagates, because merging membership
// while portrait rows exist and then silently keeping their stale person_id would diverge the denormalized copy the same batch must move.
async function childTables(db) {
  let row;
  try {
    row = await one(db, "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='person_portrait_source'");
  } catch (error) { throw failed('film_person_unavailable', error); }
  return row ? [...CHILD_TABLES, 'person_portrait_source'] : CHILD_TABLES;
}

// ---- the stored identity evidence and its in-batch fence ----

// The records of the Persons, their key rows (all of them: trust, conflict and origin), names and, for a co_credit decision, credits with the verified state of each Film.
async function readIdentity(db, ids, {withCredits = false} = {}) {
  const live = await one(db, 'SELECT COUNT(*) AS n FROM person WHERE id IN (' + marks(ids) + ') AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=person.id)', ids);
  if (live.n !== ids.length) throw failed('film_person_precondition');
  // AIR-1013: independent reads of one set run together (one round trip of latency). The batch asserts every one of them again.
  const [records, keyRows, aliases, aliasRow, creditRow] = await Promise.all([
    many(db, 'SELECT record_id,person_id,source FROM person_record WHERE person_id IN (' + marks(ids) + ') ORDER BY record_id', ids),
    many(db, 'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN (' + marks(ids) + ')) ORDER BY record_id,scheme,value', ids),
    many(db, "SELECT record_id,value FROM person_record_alias WHERE person_id IN (" + marks(ids) + ") AND kind='name' ORDER BY record_id,value", ids),
    one(db, 'SELECT COUNT(*) AS n FROM person_record_alias WHERE person_id IN (' + marks(ids) + ')', ids),
    one(db, 'SELECT COUNT(*) AS n FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + ')', ids),
  ]);
  const holders = new Map(records.map(row => [row.record_id, row.person_id]));
  if (keyRows.some(row => holders.get(row.record_id) !== row.person_id)) throw failed('film_person_precondition');
  if (JSON.stringify(keyRows).length > NEIGHBOR_PARAM_BYTES_CAP) throw failed('film_person_bounded');
  const aliasCount = Number(aliasRow.n);
  const creditCount = Number(creditRow.n);
  let credits = [];
  const films = [];
  if (withCredits) {
    // AIR-754 (review): the credits are read as DISTINCT (film, record, role) slots, so a person with many raw rows (one per source and ordinal) is no longer refused by a count of raw rows; the real bound
    // is the size of what is read (the same NEIGHBOR_PARAM_BYTES_CAP as the holder lists). The verified state of every Film is read in two bulk reads (one bound JSON list), not one query per Film.
    credits = await many(db, 'SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + ') ORDER BY film_id,record_id,role', ids);
    if (JSON.stringify(credits).length > NEIGHBOR_PARAM_BYTES_CAP) throw failed('film_person_bounded');
    const filmIds = sortedUnique(credits.map(row => row.film_id));
    if (filmIds.length) {
      const list = JSON.stringify(filmIds);
      const external = await many(db, "SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('tmdb','tmdb_tv') ORDER BY film_id,scheme,value", [list]);
      const identities = new Map((await many(db, 'SELECT id,canonical_identity FROM film WHERE id IN (SELECT value FROM json_each(?))', [list])).map(row => [row.id, row.canonical_identity]));
      for (const filmId of filmIds) films.push({id: filmId, verified: filmVerified({externalIds: external.filter(row => row.film_id === filmId).map(row => ({scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1})), canonicalIdentity: identities.get(filmId) ?? null})});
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

// The exact stored evidence, asserted inside the batch: every key row of the Persons with its trust, conflict and origin, and the number of key, alias and credit rows. A row that appeared, vanished or changed
// between the read and the commit (a new trusted row, a rejection, a distrust) makes the whole batch fail.
function identityFence(ids, identity) {
  const out = [];
  out.push(assertion('(SELECT COUNT(*) FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN (' + marks(ids) + ')))=? AND (SELECT COUNT(*) FROM person_record_alias WHERE person_id IN (' + marks(ids) + '))=? AND (SELECT COUNT(*) FROM film_person_credit_record WHERE person_id IN (' + marks(ids) + '))=?',
    [...ids, identity.keyRows.length, ...ids, identity.aliasCount, ...ids, identity.creditCount]));
  // Every key row, exactly, in ONE statement over a bound JSON list (no chunking by bound parameters): the rows of the Persons that match a listed tuple, by value, trust, conflict and origin, number the list.
  if (identity.keyRows.length) out.push(assertion("(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.person_id IN (" + marks(ids) + ") AND e.record_id=json_extract(x.value,'$[0]') AND e.scheme=json_extract(x.value,'$[1]') AND e.value=json_extract(x.value,'$[2]') AND e.trusted=json_extract(x.value,'$[3]') AND e.conflicting=json_extract(x.value,'$[4]') AND e.obtained=json_extract(x.value,'$[5]')))=?",
    [JSON.stringify(identity.keyRows.map(row => [row.record_id, row.scheme, row.value, row.trusted, row.conflicting, row.obtained])), ...ids, identity.keyRows.length]));
  return out;
}

// The member rows of a ledger decision, asserted exactly (for a replay).
function memberFence(mergeId, rows) {
  const out = [assertion('(SELECT COUNT(*) FROM person_merge_member WHERE merge_id=?)=?', [mergeId, rows.length])];
  if (rows.length) out.push(assertion("(SELECT COUNT(*) FROM person_merge_member WHERE merge_id=? AND (record_id||char(10)||from_person_id||char(10)||to_person_id) IN (SELECT value FROM json_each(?)))=?", [mergeId, boundedJson(rows.map(row => row.record_id + '\n' + row.from_person_id + '\n' + row.to_person_id)), rows.length]));
  return out;
}

// The identity evidence OUTSIDE the decided records that a decision depends on. The proof is not local: a trusted key held by a record outside is a join the decision must not ignore, and a co-credit is unique only if the decided record has exactly one partner across ALL its verified Film/role
// slots. The neighbourhood is derived from the CANDIDATE evidence, never from the links already accepted: every (scheme, value) of every key row of the decided records and, for a co_credit decision or a
// split, EVERY (film_id, role) slot the decided records are credited in (also slots only one decided record holds: an outside partner there makes the link ambiguous). The other holders are read by
// indexable lookups driven from one JSON list (json_each joined on (scheme, value) and (film_id, role); never the catalog, never a scan). A neighbourhood that does not fit the caps is REFUSED
// (`film_person_bounded`): an incomplete proof is no proof, so a decision inside a densely credited cast is the explicit prerequisite of card S3, not a partial answer.
// What was read is pinned EXACTLY: the batch asserts the exact set of holder tuples (key or slot, record id, Person id), not only their number, and the revision of every holding Person; a holder that
// appeared, vanished, was replaced or moved to another Person (a legal merge or split) between the read and the commit fails the batch even when the cardinality is unchanged. The revisions are read after
// the holders and before the evidence, so the evidence read is never newer than the fence it is judged by. The verified/unverified state of EVERY candidate Film is asserted too, not only that of the Films
// of accepted links.
// A neighbour record that the resolver would JOIN to a decided record is never absorbed: a merge is then `person_merge_unproven` (the set is incomplete), a split `person_split_unproven`.
// AIR-754 (review): the neighbourhood is read and fenced in bulk, so its size is no longer a count of records or Persons. Every holder list (key tuples, native tuples, slot tuples and the Person ids whose
// revisions are fenced) is ONE bound JSON value, read by `json_each`, and the exact holder/revision assertions of `outsideFence` take the same values. The real resource limit is the size of one bound value
// (D1: 2 MB per bound value, 100 bound parameters per statement), so each list is bounded to a quarter of that, which is thousands of holders. A larger neighbourhood is refused with film_person_bounded,
// never truncated (a partial holder set would break the proof).
export const NEIGHBOR_PARAM_BYTES_CAP = 512 * 1024;

const SLOT_JOIN = "json_each(?) j JOIN film_person_credit_record c ON c.film_id=json_extract(j.value,'$[0]') AND c.role=json_extract(j.value,'$[1]')";

// The native key of a stored record as SQL, from its id alone: scheme and value, NULL for a record with none.
const nativeOf = alias => {
  const id = alias + '.record_id';
  return {
    scheme: "CASE WHEN " + id + " GLOB 'person:tmdb_actor/*' OR " + id + " GLOB 'person:tmdb_director/*' THEN 'tmdb_person' WHEN " + id + " GLOB 'person:actor/*' OR " + id + " GLOB 'person:director/*' THEN 'letterboxd_person' END",
    value: "CASE WHEN " + id + " GLOB 'person:tmdb_actor/*' THEN substr(" + id + ",19) WHEN " + id + " GLOB 'person:tmdb_director/*' THEN substr(" + id + ",22) WHEN " + id + " GLOB 'person:actor/*' THEN substr(" + id + ",14) WHEN " + id + " GLOB 'person:director/*' THEN substr(" + id + ",17) END"
  };
};

// scope: {column: 'person_id' | 'record_id', values: [...]} selects the decided records; outsideSql excludes them from the neighbours (it names the column `person_id` unqualified).
async function neighborEvidence(db, scope, outsideSql, outsideParams, {withSlots, identity}) {
  // The decided records are one bound JSON list (a split separates any number of records; one bind per record would hit D1's 100-parameter limit at 101 records).
  const decided = scope.column + ' IN (SELECT value FROM json_each(?))';
  const decidedList = boundedJson(scope.values);
  // Start with the same complete evidence that identityFence pins, not a second read of the set.
  const selected = new Set(scope.values);
  const inScope = row => selected.has(row[scope.column]);
  const explicit = identity.keyRows.filter(inScope);
  // ADR 0242: the native key of every decided STORED record is evidence whether or not an explicit row exists, so it joins the candidate keys, and the records whose own id carries a candidate native key are holders too (indexed primary-key lookups).
  const decidedRecords = identity.records.filter(inScope);
  const keySet = new Map(explicit.map(row => [row.scheme + '\n' + row.value, {scheme: row.scheme, value: row.value}]));
  for (const row of decidedRecords) {
    const key = nativeKeyOf(row.record_id);
    if (key) keySet.set(key.scheme + '\n' + key.value, key);
  }
  const keys = [...keySet.values()].sort((a, b) => (a.scheme < b.scheme ? -1 : a.scheme > b.scheme ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  const slots = withSlots ? await many(db, 'SELECT DISTINCT film_id,role FROM film_person_credit_record WHERE ' + decided + ' ORDER BY film_id,role', [decidedList]) : [];
  const keyList = JSON.stringify(keys.map(row => [row.scheme, row.value]));
  const slotList = JSON.stringify(slots.map(row => [row.film_id, row.role]));
  const nativeCandidates = sortedUnique(keys.flatMap(row => nativeRecordIds(row.scheme, row.value)));
  const nativeList = JSON.stringify(nativeCandidates);
  const [keyHolders, slotHolders, nativeHolders] = await Promise.all([
    keys.length ? many(db, 'SELECT DISTINCT e.scheme,e.value,e.record_id,e.person_id FROM ' + KEY_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'e.person_id') + ' ORDER BY e.scheme,e.value,e.record_id', [keyList, ...outsideParams]) : [],
    slots.length ? many(db, 'SELECT DISTINCT c.film_id,c.role,c.record_id,c.person_id FROM ' + SLOT_JOIN + ' WHERE ' + outsideSql.replace('person_id', 'c.person_id') + ' ORDER BY c.film_id,c.role,c.record_id', [slotList, ...outsideParams]) : [],
    nativeCandidates.length ? many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND ' + outsideSql + ' ORDER BY record_id', [nativeList, ...outsideParams]) : [],
  ]);
  const recordIds = sortedUnique([...keyHolders.map(row => row.record_id), ...slotHolders.map(row => row.record_id), ...nativeHolders.map(row => row.record_id)]);
  const personIds = sortedUnique([...keyHolders.map(row => row.person_id), ...slotHolders.map(row => row.person_id), ...nativeHolders.map(row => row.person_id)]);
  const tuples = {
    keys: JSON.stringify(keyHolders.map(row => [row.scheme, row.value, row.record_id, row.person_id])),
    natives: JSON.stringify(nativeHolders.map(row => [row.record_id, row.person_id])),
    slots: JSON.stringify(slotHolders.map(row => [row.film_id, row.role, row.record_id, row.person_id])),
    records: JSON.stringify(recordIds), persons: JSON.stringify(personIds)
  };
  if ([keyList, slotList, ...Object.values(tuples)].some(value => value.length > NEIGHBOR_PARAM_BYTES_CAP)) throw failed('film_person_bounded');
  // The revisions come AFTER the holders and BEFORE the evidence they fence; one indexed read for every holding Person.
  const revisions = personIds.length ? (await many(db, "SELECT v.value AS id, COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=v.value),0) AS revision FROM json_each(?) v ORDER BY v.value", [tuples.persons])).map(row => ({id: row.id, revision: Number(row.revision)})) : [];
  const persons = [], externalIds = [], credits = [];
  if (recordIds.length) {
    const [own, aliases] = await Promise.all([
      many(db, 'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE record_id IN (SELECT value FROM json_each(?)) ORDER BY record_id,scheme,value', [tuples.records]),
      many(db, "SELECT record_id,value FROM person_record_alias WHERE record_id IN (SELECT value FROM json_each(?)) AND kind='name' ORDER BY record_id,value", [tuples.records]),
    ]);
    for (const id of recordIds) persons.push({id, original: null, aliases: aliases.filter(row => row.record_id === id).map(row => ({kind: 'name', value: row.value})), localization: null});
    for (const row of own) externalIds.push({recordId: row.record_id, scheme: row.scheme, value: row.value, trusted: row.trusted === 1, conflicting: row.conflicting === 1, obtained: row.obtained});
    for (const row of slotHolders) credits.push({filmId: row.film_id, personId: row.record_id, role: row.role});
  }
  return {
    persons, externalIds, credits, revisions, personIds, keyList, slotList, nativeList,
    nativeTuples: JSON.stringify(nativeHolders.map(row => [row.record_id, row.person_id])), nativeCount: nativeHolders.length,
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
  if (JSON.parse(nb.nativeList).length) {
    out.push(assertion('(SELECT COUNT(*) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND ' + outsideSql + ')=? AND '
      + "(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=json_extract(x.value,'$[0]') AND r.person_id=json_extract(x.value,'$[1]')))=?",
      [nb.nativeList, ...outsideParams, nb.nativeCount, nb.nativeTuples, nb.nativeCount]));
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

const OWNER_UNAVAILABLE = OWNER_AUTHORITY_UNAVAILABLE;

// READ ONLY (AIR-982 S6b, ADR 0270 decision 7): what an owner merge of `personIds` would do, judged by the same read half as the writer. The owner evidence is MODELLED as stored (the carrier of the survivor linked to the carrier of every
// retired Person), because the confirmation writes it before the membership step; `stored` judges the evidence exactly as stored (the registration check, which needs step 1 done). Nothing is written and nothing is registered. Returns the plan, the retired Persons' redirects that would be repointed and the search-unit
// statements the merge batch would carry (`index`, null while the staged tables are absent).
export async function previewMerge(env, {personIds: rawIds, stored = false}) {
  const ids = sortedUnique((rawIds || []).map(personId));
  if (ids.length !== (rawIds || []).length || ids.length < 2) throw failed('film_person_invalid');
  if (ids.length > MERGE_PERSON_CAP) throw failed('film_person_bounded');
  await readyAuthority(env);
  const db = database(env);
  const read = await readMergePlan(env, db, {ids, basis: OWNER_MERGE_BASIS, proposeLinks: !stored});
  const movingRecords = read.plan.moving.map(item => item.recordId);
  const index = await planMembershipSearchIndex(db, ids, [[read.survivor, movingRecords]]);
  const repointed = await many(db, 'SELECT from_id,to_person_id FROM person_redirect WHERE to_person_id IN (' + marks(read.plan.retired) + ') ORDER BY from_id', read.plan.retired);
  return {...read, ids, repointed, index};
}

// MERGE: the listed Persons become one. The survivor is deterministic (a trusted TMDB key, a Letterboxd key, the smallest id); the others are retired with a redirect and keep their ids resolvable.
// input: {mergeId (the stable identity of the decision), personIds (2 to MERGE_PERSON_CAP; more is refused with film_person_bounded, the S3 boundary), expectedRevisions: {personId: revision} for EVERY listed Person,
//         basis: same_key|external_bridge|co_credit, guards?, at, receiptMark?}
// basis `owner` judges the owner `same` decisions the owner-review authority stored, read by the writer itself (a link that leaves the set is refused); there is no `decisions` input: any is refused with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed.
// Refused: `person_merge_unproven` (the stored evidence, together with the other holders of the keys and credits it stands on, does not make exactly the listed Persons one human by that basis),
// `film_person_precondition` (a Person is a redirect, or the stored evidence, its neighbours or the history of the set changed since the read), `film_person_revision_conflict` (a lost revision race),
// `person_merge_id_reused` (the id names a different command), `person_decision_consumed` (a replay carrying a receipt).
// The carrier record of a Person is the deterministic first native member record (ADR 0270 decision 6); the owner `same` evidence of a merge links the carrier of the survivor to the carrier of each retired Person.
const carrierOf = (recordIds) => recordIds.find(recordId => nativeKeyOf(recordId)) ?? recordIds[0];
export function ownerMergeLinks({survivor, losers, recordsOf}) { return losers.map(id => [carrierOf(recordsOf(survivor)), carrierOf(recordsOf(id))]); }
// The snapshot as it would be once the proposed owner links were stored (the preview of a merge whose evidence is not written yet); the incoming link carries no time, like a stored link without one.
const withPendingLinks = (snapshot, pairs) => {
  const out = new Map([...snapshot.out].map(([from, list]) => [from, [...list]]));
  for (const [from, to] of pairs) out.set(from, [...(out.get(from) ?? []), {id: to, at: null, reason: null}]);
  return {...snapshot, out};
};

// The READ half of a merge: the stored identity of the Persons, the neighbourhood of their evidence, the owner evidence and the identity decision (the single resolver). SELECT only. mergePersons runs it before it writes and
// previewMerge (the owner command preview, ADR 0270 decision 7) runs the very same function, so what is previewed is what the writer judges. `proposeLinks` (preview of an owner merge whose evidence is not stored yet) models the
// owner links the confirmation would write, between the carrier of the survivor and the carrier of every retired Person, as stored.
async function readMergePlan(env, db, {ids, basis, chained = false, snapshot = null, proposeLinks = false, sameFilmName = false}) {
  // AIR-1310: a same-name, same-Film merge is judged by its own proof, not by the role-bound co-credit of the resolver.
  const byName = sameFilmName ? await sameFilmNameProof(db, ids) : null;
  const slots = basis === 'co_credit' && !byName;
  const identity = await readIdentity(db, ids, {withCredits: slots});
  const facts = ids.map(id => ({
    id,
    recordIds: identity.records.filter(row => row.person_id === id).map(row => row.record_id),
    keys: identity.keyRows.filter(row => row.person_id === id && row.trusted === 1 && row.conflicting === 0),
  }));
  const plan = planMerge({persons: facts});
  if (!plan.ok) throw failed(plan.reason === 'bounded' ? 'film_person_bounded' : 'film_person_invalid');
  const survivor = plan.survivor;
  // THE IDENTITY DECISION: the single resolver over the stored evidence of exactly these Persons (the native key of each stored record is always evidence) together with the other holders of every key they hold and every
  // candidate credit they share (the neighbourhood is derived from the candidate evidence, not from accepted links); the set must come out as exactly one human.
  const recordIds = facts.flatMap(item => item.recordIds);
  const setRecords = new Set(recordIds);
  // The owner `same` decisions: the stored links of the owner-review rows of the decided records and of their neighbours (read below, after the neighbourhood is known). Other bases judge no owner decision.
  let owner = null;
  const ownerLinks = new Map();
  const withLinks = person => (ownerLinks.has(person.id) ? {...person, roleLinks: ownerLinks.get(person.id)} : person);
  const resolve = nb => canonicalPersons({persons: [...identity.persons, ...(nb ? nb.persons : [])].map(withLinks), externalIds: [...identity.externalIds, ...(nb ? nb.externalIds : [])], credits: [...identity.credits, ...(nb ? nb.credits : [])], films: identity.films, decisions: []});
  const humanOf = model => {
    const humans = new Set(recordIds.map(id => model.humanOf[id] ?? null));
    return humans.size === 1 && !humans.has(null) ? model.humans.find(item => item.id === [...humans][0]) : null;
  };
  const outsideSql = 'person_id NOT IN (' + marks(ids) + ')';
  const nb = await neighborEvidence(db, {column: 'person_id', values: ids}, outsideSql, ids, {withSlots: slots, identity});
  let proposed = [];
  if (basis === OWNER_MERGE_BASIS) {
    // The stored owner `same` links of the decided records (one bounded, generation-pinned read of the existing owner rows). A relevant link that leaves the decided set (an owner link to another record, stored or not)
    // is evidence the proposed set does not contain: the command is refused with nothing written, never completed by dropping the link or by picking a winner (the owner corrects it explicitly).
    const stored = snapshot ?? await readOwnerPersonSnapshot(env);
    if (proposeLinks) proposed = ownerMergeLinks({survivor, losers: plan.retired, recordsOf: id => facts.find(item => item.id === id).recordIds});
    const view = proposed.length ? withPendingLinks(stored, proposed) : stored;
    const incident = ownerIncident(view, recordIds);
    if (incident.outside.length) throw failed('person_merge_unproven');
    owner = {snapshot: stored, incident};
    for (const person of incident.persons) ownerLinks.set(person.id, person.roleLinks);
  }
  const human = byName ? byName.human : humanOf(resolve(nb));
  // `chained`: one step of a human of more Persons than one batch can fence. The records must still be ONE resolver human (no record outside it is joined) and the step must be connected by that human's links;
  // the rest of the human stays with its Persons and is reached by the next step.
  const personOfRecord = Object.fromEntries(facts.flatMap(item => item.recordIds.map(id => [id, item.id])));
  const proven = byName ? true : human && (chained === true
    ? connectedStep({links: human.links, personOfRecord, personIds: ids, basis})
    : !human.memberIds.some(id => !setRecords.has(id)) && human.links.some(link => link.basis === basis));
  if (!proven) throw failed('person_merge_unproven');
  const parent = await latestMerge(db, ids);
  // The ledger keeps the EVIDENCE digest (ADR 0236 decision 1): the basis, the listed Persons, the links the resolver found, every outside row and credit it was judged against and the Films it stood on.
  const digest = await evidenceDigest({kind: 'merge', basis, personIds: ids, survivor, links: human.links, keyRows: identity.externalIds, outsideKeys: nb.externalIds, outsideCredits: nb.credits, films: identity.films, holders: [nb.keyTuples, nb.slotTuples], revisions: nb.revisions, ...(owner ? {owner: {generation: owner.snapshot.generation, rows: owner.snapshot.rowCount, links: owner.incident.links}} : {})});
  return {identity, facts, plan, survivor, recordIds, outsideSql, nb, human, parent, digest, owner, proposed, proof: byName ? byName.statements : []};
}

// The owner's «different» and an undone merge, asserted inside the batch of an automatic merge.
export function ownerRefusalFence(ids, facts) {
  const current = JSON.stringify([...facts.currentIds].filter(([, now]) => ids.includes(now)));
  return [
    {sql: 'NOT EXISTS (SELECT 1 ' + SPLIT_RECORDS + ')', params: [JSON.stringify(ids)]},
    {sql: "NOT EXISTS (SELECT 1 FROM person_duplicate_dismissal d JOIN json_each(?) a ON json_extract(a.value,'$[0]')=d.person_low JOIN json_each(?) b ON json_extract(b.value,'$[0]')=d.person_high WHERE json_extract(a.value,'$[1]')<>json_extract(b.value,'$[1]'))", params: [current, current]},
  ];
}

// ---- AIR-1310: one full name and one shared Film ----
// The writer's proof of a same-name, same-Film merge: the judgment over exactly the listed People, and the facts it stands on asserted again inside the batch.
async function sameFilmNameProof(db, ids) {
  // Judged over the whole chain of namesakes, not the listed People alone: a part of a group is never merged.
  const involved = sortedUnique([...ids, ...(await readNamesakes(db, ids)).filter(row => row.auto).flatMap(row => row.ids), ...(await readRussianMatches(db, ids)).flatMap(match => match.ids)]);
  const facts = await readSameFilmFacts(db, involved);
  const group = judgeSameFilmName(facts).find(item => item.personIds.includes(ids[0]));
  if (!group || group.refused || group.personIds.join('\n') !== ids.join('\n')) throw failed('person_merge_unproven');
  const statements = ownerRefusalFence(ids, facts).map(guard => assertion(guard.sql, guard.params));
  // an edge of a Person with no Film stands on that absence and on the one holder of the name that has Films
  const named = group.edges.filter(edge => edge.name !== null).flatMap(edge => edge.personIds.map(id => [edge.name, id]));
  const credited = group.edges.filter(edge => edge.filmId !== null).flatMap(edge => edge.personIds.map(id => [id, edge.filmId]));
  for (const edge of group.edges.filter(item => item.filmless)) {
    statements.push(assertion('NOT EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=?)', [edge.filmless]));
    statements.push(assertion("(SELECT COUNT(DISTINCT t.person_id) FROM person_search_term t WHERE t.kind='name' AND t.term=? AND EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=t.person_id))=1", [edge.name]));
  }
  statements.push(assertion("(SELECT COUNT(*) FROM json_each(?) x2 WHERE EXISTS (SELECT 1 FROM person_search_term t WHERE t.kind='name' AND t.term=json_extract(x2.value,'$[0]') AND t.person_id=json_extract(x2.value,'$[1]') AND (t.src_mask & " + AUTO_NAME_MASK + ")<>0) AND (SELECT COUNT(*) FROM (SELECT 1 FROM person_search_term x WHERE x.kind='name' AND x.term=json_extract(x2.value,'$[0]') LIMIT " + (PERSON_NAMESAKE_CAP + 1) + "))<=" + PERSON_NAMESAKE_CAP + ")=?", [boundedJson(named), named.length]));
  statements.push(assertion("(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=json_extract(x.value,'$[0]') AND c.film_id=json_extract(x.value,'$[1]')))=?", [boundedJson(credited), credited.length]));
  // an edge of the Russian-name rule stands on each side still holding its spelling, their role on the Film and no third holder of any spelling on it
  for (const edge of group.edges.filter(item => item.russian)) {
    const {ids: pair, terms, variants, filmId, role} = edge.russian;
    statements.push(assertion("(SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM person_search_term t WHERE t.kind='name' AND t.term=json_extract(x.value,'$[0]') AND t.person_id=json_extract(x.value,'$[1]')))=2", [JSON.stringify(pair.map((id, at) => [terms[at], id]))]));
    statements.push(assertion('(SELECT COUNT(DISTINCT person_id) FROM film_person_credit_record WHERE person_id IN (?,?) AND film_id=? AND role=?)=2', [...pair, filmId, role]));
    statements.push(assertion("NOT EXISTS (SELECT 1 FROM json_each(?) v CROSS JOIN person_search_term t ON t.kind='name' AND t.term=v.value CROSS JOIN film_person_credit_record c ON c.person_id=t.person_id AND c.film_id=? WHERE t.person_id NOT IN (?,?))", [JSON.stringify(variants), filmId, ...pair]));
  }
  return {human: {links: group.edges}, statements};
}

// MERGE: the listed Persons become one. The survivor is deterministic (a trusted TMDB key, a Letterboxd key, the smallest id); the others are retired with a redirect and keep their ids resolvable.
// input: {mergeId (the stable identity of the decision), personIds (2 to MERGE_PERSON_CAP; more is refused with film_person_bounded, the S3 boundary), expectedRevisions: {personId: revision} for EVERY listed Person,
//         basis: same_key|external_bridge|co_credit, guards?, at, receiptMark?, sameFilmName? (AIR-1310: with basis co_credit, proven by one full name and one shared Film instead of the resolver's co-credit)}
// basis `owner` judges the owner `same` decisions the owner-review authority stored, read by the writer itself (a link that leaves the set is refused); there is no `decisions` input: any is refused with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed.
// AIR-982 S6b (ADR 0270 decision 7): `ownerDecision` (a stored `merge` decision id, basis `owner`) is the authenticated owner command. The caller supplies neither the Persons, the revisions nor the merge id: they are the stored decision's
// (`owner:<id>` is the ledger id, one revision per listed Person, the survivor the decision names must be the one the planner derives), and the batch pins the owner snapshot it read, the SAME snapshot the identity decision judged.
// Refused: `person_merge_unproven` (the stored evidence, together with the other holders of the keys and credits it stands on, does not make exactly the listed Persons one human by that basis),
// `film_person_precondition` (a Person is a redirect, or the stored evidence, its neighbours or the history of the set changed since the read), `film_person_revision_conflict` (a lost revision race),
// `person_merge_id_reused` (the id names a different command), `person_decision_consumed` (a replay carrying a receipt).
export async function mergePersons(env, input) {
  const at = text(input?.at, 32);
  const basis = input?.basis;
  if (input?.decisions !== undefined) throw failed(OWNER_UNAVAILABLE);
  // An owner decision is what the owner-review authority stored: the caller names only its id (and the receipt mark).
  const owner = await ownerCommand(env, input, d => d.action === 'merge');
  if (owner && basis !== OWNER_MERGE_BASIS) throw failed('film_person_invalid');
  const mergeId = owner ? 'owner:' + owner.decision.id : text(input?.mergeId, 200);
  const rawIds = owner ? owner.decision.personIds : input?.personIds;
  if (!(MERGE_BASES.includes(basis) || basis === OWNER_MERGE_BASIS) || !Array.isArray(rawIds)) throw failed('film_person_invalid');
  const ids = sortedUnique(rawIds.map(personId));
  if (ids.length !== rawIds.length) throw failed('film_person_invalid');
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
  const entities = owner ? ids.map(id => ({kind: 'person', id, expected: owner.decision.revisions[id]})) : expectedOf(input, ids);
  if (ids.length < 2) throw failed('film_person_invalid');
  if (ids.length > MERGE_PERSON_CAP) throw failed('film_person_bounded');
  const sameFilmName = input.sameFilmName === true;
  if (sameFilmName && (basis !== 'co_credit' || owner || input.chained === true)) throw failed('film_person_invalid');
  const read = await readMergePlan(env, db, {ids, basis, chained: input.chained === true, snapshot: owner ? owner.snapshot : null, sameFilmName});
  const {identity, plan, survivor, recordIds, outsideSql, nb, human, parent, digest} = read;
  // The survivor is derived from the evidence, never named by a caller: a decision about another survivor was not what the owner confirmed.
  if (owner && owner.decision.survivorId !== survivor) throw failed('film_person_precondition');
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: survivor});
  const expected = new Map(entities.map(entity => [entity.id, entity.expected]));
  const moving = plan.moving;
  const losers = plan.retired;
  const statements = prefix(gate, entities, authority, ids);
  statements.push(parentGuard(ids, parent), ...guards, ...identityFence(ids, identity), ...outsideFence(outsideSql, ids, nb), ...filmFence(identity.films), ...read.proof);
  // A record the owner edges reach is evidence like a key holder: its native key joins the candidate keys, so the holder fence pins where it is stored AND that a not-yet-stored target stays absent (its admission replans).
  if (read.owner) statements.push(...ownerSnapshotStatements(read.owner.snapshot, assertion));
  // Two distinct NATIVE values of one scheme are never one human (ADR 0242): a backstop of the resolver's decision, in the batch, over the stored RECORD IDS (not over optional evidence rows).
  const na = nativeOf('a'), nb2 = nativeOf('b');
  statements.push(assertion('NOT EXISTS (SELECT 1 FROM person_record a JOIN person_record b ON (' + na.scheme + ')=(' + nb2.scheme + ') AND (' + na.value + ')<>(' + nb2.value + ') WHERE a.person_id IN (' + marks(ids) + ') AND b.person_id IN (' + marks(ids) + '))', [...ids, ...ids]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id IN (' + marks(ids) + '))=?', [...ids, recordIds.length]));
  const moves = boundedJson(moving.map(item => [item.recordId, item.from]));
  // The ledger drives the child updates below: every planned tuple must still exist and
  // the retiring holders must have no other records, even after a same-size membership race.
  statements.push(assertion("(SELECT COUNT(*) FROM person_record WHERE (record_id,person_id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)))=? AND (SELECT COUNT(*) FROM person_record WHERE person_id IN (" + marks(losers) + '))=?', [moves, moving.length, ...losers, moving.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [mergeId, parent, 'merge', survivor, basis, digest, at]]);
  statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) SELECT ?,json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\'),? FROM json_each(?)', [mergeId, survivor, moves]]);
  // Keep the owner sweep (including orphan claims), but build the evidenced keys once, not a probe per unrelated claim.
  statements.push(['DELETE FROM person_key_claim WHERE person_id IN (' + marks(ids) + ') OR (scheme,value) IN (SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN (' + marks(ids) + ')))', [...ids, ...ids]]);
  statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE person_id IN (' + marks(losers) + ')', [survivor, at, ...losers]]);
  for (const table of await childTables(db)) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE record_id IN (SELECT record_id FROM person_merge_member WHERE merge_id=?)', [survivor, mergeId]]);
  // A redirect that already points at a retired Person is repointed, so a chain of merges stays one hop.
  statements.push(['UPDATE person_redirect SET to_person_id=? WHERE to_person_id IN (' + marks(losers) + ')', [survivor, ...losers]]);
  statements.push(['INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ' + losers.map(() => '(?,?,?)').join(','), losers.flatMap(id => [id, survivor, at])]);
  statements.push(...claimsOfKeys(keysOfPersonsSql(1), keyParamsOf([survivor]), ids));
  const movingRecords = moving.map(item => item.recordId);
  const movedFilms = await movingCreditFilms(db, movingRecords);
  statements.push(...movingCreditFilmStatements(fenced.assertSql, {recordIds: movingRecords, films: movedFilms, at}));
  for (const id of ids) statements.push([fenced.BUMP, ['person', id, at]]);
  const index = await planMembershipSearchIndex(db, ids, [[survivor, movingRecords]]);
  await commit(env, gate, statements, entities, tail, movedFilms.map(film => ({kind: 'film', id: film.id, expected: film.revision})), index ? index.statements : []);
  return {mergeId, survivor, retired: losers, moved: moving.map(item => item.recordId), links: human.links, revisions: Object.fromEntries(ids.map(id => [id, expected.get(id) + 1])), already: false};
}

// The READ half of a split: the stored identity of the Person, the neighbourhood of the separated records and the regrouping of their complete evidence, with the fresh ids the new Persons would get. SELECT only. splitPerson
// runs it before it writes and previewSplit (the owner command preview, ADR 0270 decision 6) runs the very same function, so what is previewed is what the writer plans.
async function readSplitPlan(db, {person, separate, splitId}) {
  const identity = await readIdentity(db, [person], {withCredits: true});
  const recordIds = identity.records.map(row => row.record_id);
  const base = {personId: person, recordIds, separate, persons: identity.persons, externalIds: identity.externalIds, credits: identity.credits, films: identity.films};
  // The neighbourhood of the SEPARATED records (all their keys and candidate credits), then one resolver pass over their complete evidence.
  const outsideSql = 'person_id <> ?';
  const nb = await neighborEvidence(db, {column: 'record_id', values: separate}, outsideSql, [person], {withSlots: true, identity});
  const plan = planSplit({...base, neighborPersons: nb.persons, neighborExternalIds: nb.externalIds, neighborCredits: nb.credits});
  if (!plan.ok) throw failed(plan.reason === 'native_key_not_closed' ? 'person_split_native_key' : plan.reason === 'neighbor_joined' ? 'person_split_unproven' : 'film_person_invalid');
  if (plan.groups.length > SPLIT_GROUP_CAP) throw failed('film_person_bounded');
  const groups = [];
  for (const recordIds of plan.groups) groups.push({personId: await mintSplitPersonId({splitId, recordIds}), recordIds});
  return {identity, recordIds, outsideSql, nb, plan, groups};
}

// READ ONLY (AIR-982 S6a, ADR 0270 decision 6): what an owner detach of `separate` from `personId` would do, planned by the same read half as the writer. Nothing is written and nothing is registered. `splitId` is the stable identity
// the command would carry (`owner:<decision id>`), so the fresh Person ids are exactly the ones the writer would mint. Returns the regrouping, the identity evidence that moves, the other holders of the keys and the search-unit
// statements the writer's batch would carry (`index`, null while the staged tables are absent).
export async function previewSplit(env, {personId: person, separate: rawSeparate, splitId}) {
  const separate = sortedUnique((rawSeparate || []).map(personId));
  if (!separate.length) throw failed('film_person_invalid');
  await readyAuthority(env);
  const db = database(env);
  const read = await readSplitPlan(db, {person: personId(person), separate, splitId: text(splitId, 200)});
  const index = await planMembershipSearchIndex(db, [person], read.groups.map(group => [group.personId, group.recordIds]));
  return {...read, separate, index};
}

// SPLIT: records leave a Person. Each separated group becomes a NEW Person with a fresh id (never a retired one); the remaining records stay with the original, which keeps its id and its redirects.
// The separated records are regrouped by the single resolver from their COMPLETE current evidence: key rows (a rejected bridge row links nothing), credits on verified Films (co_credit) and the other holders of the keys and credits those links stand on; two separated records that are still one human stay together. Each
// record carries all of its own aliases, ids, credits, ordinals and portrait evidence with it, including rows imported after the merge, because they were written against its record_id.
// input: {splitId (the stable identity of the decision), personId, expectedRevision, separate: [recordId...], guards?, reverts?: mergeId, facts?: [{factId, kind, scope: [recordId...]}], at, receiptMark?}
// No `decisions` (see mergePersons: `person_owner_authority_unavailable`). Person-level facts keep their scope: a fact wholly inside one resulting Person goes with it, a fact spanning several is transferred
// to none (planFactScopes); the returned `scopes` is that plan, which the writers of the Person state (card S5) apply. The separated set must be CLOSED UNDER NATIVE KEYS (ADR 0242 decision 3): the actor and the director record of one native key leave together or not at all (`person_split_native_key`). A bridge key shared with a staying record does not refuse
// the split (detaching is how a wrong link is corrected); the key then maps to no Person until its wrong row is rejected. A Person with many records has no continuation here: it is the explicit prerequisite of card S3 (offline reconciliation), never truncated.
export async function splitPerson(env, input) {
  const at = text(input?.at, 32);
  if (!Array.isArray(input.separate) || !input.separate.length) throw failed('film_person_invalid');
  if (input.decisions !== undefined) throw failed(OWNER_UNAVAILABLE);
  const separate = sortedUnique(input.separate.map(personId));
  // An owner detach is identified by its stored decision (`owner:<id>` is the one stable split command identity) and is authorized for the holder and revision the owner saw: the caller supplies neither.
  const owner = await ownerCommand(env, input, d => d.action === 'detach' && d.recordIds.length === separate.length && d.recordIds.every((id, index) => id === separate[index]));
  const splitId = owner ? 'owner:' + owner.decision.id : text(input?.splitId, 200), person = owner ? owner.decision.personId : personId(input?.personId);
  const guards = guardsOf(input);
  // AIR-982 S6b: an owner decision that `reverts` a merge is the id-restoring undo; the caller never supplies `reverts` on an owner command (ownerCommand refuses it).
  const restoring = !!(owner && owner.decision.reverts !== undefined);
  const reverts = restoring ? owner.decision.reverts : input.reverts === undefined ? null : text(input.reverts, 200);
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
  if (restoring) return revertMerge(env, {db, gate, authority, owner, input, splitId, person, separate, reverts, guards, at});
  const expectedRevision = owner ? owner.decision.revision : fenced.revisionOf(input.expectedRevision);
  const {identity, recordIds, outsideSql, nb, plan, groups} = await readSplitPlan(db, {person, separate, splitId});
  const created = groups.map(group => group.personId);
  const entities = [{kind: 'person', id: person, expected: expectedRevision}, ...created.map(id => ({kind: 'person', id, expected: 0}))];
  const parent = await latestMerge(db, [person]);
  const digest = await evidenceDigest({kind: 'split', ...(owner ? {ownerDecision: owner.decision.id} : {}), personId: person, separate, reverts, groups: groups.map(group => group.recordIds), staying: plan.staying, links: plan.links, keyRows: identity.externalIds, outsideKeys: nb.externalIds, outsideCredits: nb.credits, films: identity.films, holders: [nb.keyTuples, nb.slotTuples], revisions: nb.revisions});
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: person});
  const all = [person, ...created];
  const moving = groups.flatMap(group => group.recordIds.map(recordId => ({recordId, to: group.personId})));
  const statements = fenced.head(gate, entities);
  statements.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND mode=?)', [authority.generation, authority.mode]));
  statements.push(assertion('EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id IN (' + marks(all) + '))', [person, ...all]));
  if (owner) statements.push(...owner.pins(assertion));
  statements.push(parentGuard([person], parent), ...guards, ...identityFence([person], identity), ...outsideFence(outsideSql, [person], nb), ...filmFence(identity.films));
  if (reverts !== null) statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND reverted_by IS NULL AND survivor_person_id=?)", [reverts, person]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=?)=?', [person, recordIds.length]));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=? AND record_id IN (SELECT value FROM json_each(?)))=?', [person, boundedJson(moving.map(item => item.recordId)), moving.length]));
  for (const group of groups) statements.push(['INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (?,?,1,?) ON CONFLICT(id) DO NOTHING', [group.personId, group.personId, at]]);
  statements.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(created) + ') AND role_id=id)=?', [...created, created.length]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [splitId, parent, 'split', person, 'split', digest, at]]);
  statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) SELECT ?,json_extract(value,\'$[0]\'),?,json_extract(value,\'$[1]\') FROM json_each(?)', [splitId, person, boundedJson(moving.map(item => [item.recordId, item.to]))]]);
  if (reverts !== null) {
    statements.push(['UPDATE person_merge SET reverted_by=? WHERE merge_id=? AND reverted_by IS NULL', [splitId, reverts]]);
    statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [reverts, splitId]));
  }
  statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);
  const tables = await childTables(db); // one probe for the whole decision, read before any statement of it is committed (and reused for every group)
  for (const group of groups) {
    const list = boundedJson(group.recordIds);
    statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE record_id IN (SELECT value FROM json_each(?))', [group.personId, at, list]]);
    for (const table of tables) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE record_id IN (SELECT value FROM json_each(?))', [group.personId, list]]);
  }
  statements.push(...claimsOfKeys(keysOfPersonsSql(all.length), keyParamsOf(all), all));
  const movingRecords = moving.map(item => item.recordId);
  const movedFilms = await movingCreditFilms(db, movingRecords);
  statements.push(...movingCreditFilmStatements(fenced.assertSql, {recordIds: movingRecords, films: movedFilms, at}));
  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);
  const index = await planMembershipSearchIndex(db, [person], groups.map(group => [group.personId, group.recordIds]));
  await commit(env, gate, statements, entities, tail, movedFilms.map(film => ({kind: 'film', id: film.id, expected: film.revision})), index ? index.statements : []);
  const after = [{personId: person, recordIds: plan.staying}, ...groups];
  return {splitId, personId: person, created: groups, staying: plan.staying, scopes: planFactScopes({facts: input.facts, groups: after}), revisions: {[person]: expectedRevision + 1, ...Object.fromEntries(created.map(id => [id, 1]))}, already: false};
}

// ---- AIR-982 S6b (ADR 0270 decision 7): the id-restoring UNDO of an owner merge ----------------------------------------------------------------------------------------------------------------------------------------------------------
// `undo_not_exact` is the COMPLETE refusal set of an undo (typed, `details.blockers` lists every blocker found; checked at registration and again in the batch by the ledger fences of revertMerge):
//   merge_missing / not_a_merge / already_reverted / survivor_mismatch   the ledger row is not an unreverted merge whose survivor is the named Person
//   survivor_redirected / member_moved                                   the survivor is itself a redirect now, or any member record is no longer held by the survivor (a later merge of the survivor into another Person,
//                                                                         a later detach or split of a record): the existing parentGuard covers only the survivor's own ledger
//   later_operation                                                      a ledger descendant of this merge exists (`parent_merge_id`), or the survivor's newest ledger row is not this merge
//   restored_id_state                                                    a restored id is not a person row, still holds a record, or is not a redirect to the survivor
//   fact_spans_groups                                                    a Person-level fact (a name source whose stored scope names records of more than one restore group) would be transferred to none (planFactScopes): a silent loss
//   redirect_not_derivable                                               a redirect that pointed at a retired Person and was repointed to the survivor by the merge has no prior target the ledger can derive (rule 3)
//   separate_differs / restore_set_differs                               the caller's record list is not the full ledger member set, or the decision pins other restored ids than the ledger names
// REDIRECT RULE 3 (derived, no schema): a redirect C -> survivor at undo time, with C not a restored id, is restored to C -> B iff the ledger chain of THIS merge (`parent_merge_id`, newest first) holds exactly one unreverted earlier merge M0
// whose members came from C and whose survivor B is a restored id; it stays C -> survivor iff that M0's survivor is the survivor itself. `latestMerge` yields ONE parent across all listed ids, so for a MULTI-LOSER merge the chain is not unique
// per redirect and the rule over-refuses (`redirect_not_derivable`): safe, never wrong. The documented fallback is one ledger child table of the repointed redirects per merge, a schema item with its own owner-assigned number.
const REVERT_CHAIN_CAP = 64;
async function readRevertPlan(db, {person, reverts}) {
  const blockers = [];
  const merge = await one(db, 'SELECT merge_id,kind,survivor_person_id,reverted_by,parent_merge_id FROM person_merge WHERE merge_id=?', [reverts]);
  if (!merge) return {blockers: [{code: 'merge_missing'}], merge: null, members: [], restored: [], groups: []};
  if (merge.kind !== 'merge') blockers.push({code: 'not_a_merge', kind: merge.kind});
  if (merge.reverted_by !== null) blockers.push({code: 'already_reverted', revertedBy: merge.reverted_by});
  if (merge.survivor_person_id !== person) blockers.push({code: 'survivor_mismatch', survivor: merge.survivor_person_id});
  const members = await many(db, 'SELECT record_id,from_person_id,to_person_id FROM person_merge_member WHERE merge_id=? ORDER BY record_id', [reverts]);
  const restored = sortedUnique(members.map(row => row.from_person_id));
  const groups = restored.map(id => ({personId: id, recordIds: members.filter(row => row.from_person_id === id).map(row => row.record_id)}));
  if (blockers.length) return {blockers, merge, members, restored, groups};
  if (await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [person])) return {blockers: [{code: 'survivor_redirected'}], merge, members, restored, groups};
  const holders = new Map((await many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))', [boundedJson(members.map(row => row.record_id))])).map(row => [row.record_id, row.person_id]));
  for (const row of members) if (holders.get(row.record_id) !== person) blockers.push({code: 'member_moved', recordId: row.record_id, holder: holders.get(row.record_id) ?? null});
  const newest = await latestMerge(db, [person]);
  const descendants = await many(db, 'SELECT merge_id,kind FROM person_merge WHERE parent_merge_id=? ORDER BY seq', [reverts]);
  if (newest !== reverts || descendants.length) blockers.push({code: 'later_operation', newest, descendants: descendants.map(row => ({mergeId: row.merge_id, kind: row.kind}))});
  const redirects = await many(db, 'SELECT from_id,to_person_id FROM person_redirect WHERE to_person_id=? ORDER BY from_id', [person]);
  const redirectOf = new Map(redirects.map(row => [row.from_id, row.to_person_id]));
  for (const id of restored) {
    const exists = await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [id]);
    const held = Number((await one(db, 'SELECT COUNT(*) AS n FROM person_record WHERE person_id=?', [id])).n);
    if (!exists || held !== 0 || !redirectOf.has(id)) blockers.push({code: 'restored_id_state', personId: id, exists: !!exists, records: held, redirect: redirectOf.get(id) ?? null});
  }
  // rule 3
  const restoredSet = new Set(restored);
  const chain = [];
  for (let cursor = merge.parent_merge_id; cursor && chain.length < REVERT_CHAIN_CAP;) {
    const row = await one(db, 'SELECT merge_id,kind,survivor_person_id,reverted_by,parent_merge_id FROM person_merge WHERE merge_id=?', [cursor]);
    if (!row) break;
    chain.push(row);
    cursor = row.parent_merge_id;
  }
  const repoint = [], keep = [];
  for (const row of redirects.filter(item => !restoredSet.has(item.from_id))) {
    const candidates = [];
    for (const earlier of chain) if (earlier.kind === 'merge' && earlier.reverted_by === null && await one(db, 'SELECT 1 AS x FROM person_merge_member WHERE merge_id=? AND from_person_id=?', [earlier.merge_id, row.from_id])) candidates.push(earlier);
    const target = candidates.length === 1 ? candidates[0].survivor_person_id : null;
    if (target === person) keep.push({from: row.from_id, to: person});
    else if (target !== null && restoredSet.has(target)) repoint.push({from: row.from_id, to: target});
    else blockers.push({code: 'redirect_not_derivable', from: row.from_id, reason: candidates.length === 0 ? 'absent' : candidates.length > 1 ? 'ambiguous' : 'survivor_outside_set'});
  }
  // Person-level facts: a name source of a member record whose stored scope names records of more than one restore group is transferred to none by planFactScopes, so it refuses and is listed.
  const home = new Map([...holders.keys()].map(recordId => [recordId, members.find(row => row.record_id === recordId).from_person_id]));
  const own = await many(db, 'SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id', [person]);
  for (const row of own) if (!home.has(row.record_id)) home.set(row.record_id, person);
  const facts = await many(db, "SELECT s.person_id AS record_id,s.source,s.provenance_json FROM person_record r JOIN person_localization_source s ON s.person_id=r.record_id WHERE r.person_id=? AND json_valid(s.provenance_json)=1 AND json_type(s.provenance_json,'$.scope')='array' ORDER BY s.person_id,s.source", [person]);
  for (const fact of facts) {
    const scope = JSON.parse(fact.provenance_json).scope.filter(item => typeof item === 'string');
    const spanned = sortedUnique(scope.map(recordId => home.get(recordId)).filter(value => value !== undefined));
    if (spanned.length > 1) blockers.push({code: 'fact_spans_groups', recordId: fact.record_id, source: fact.source, personIds: spanned});
  }
  return {blockers, merge, members, restored, groups, repoint, keep, facts: facts.length, survivorRecords: own.map(row => row.record_id), homeOf: Object.fromEntries(home)};
}

// READ ONLY: the undo of `reverts` as the writer would plan it, the revisions it pins (the survivor and every restored id, read now) and the search-unit statements of its batch. Throws `undo_not_exact` listing every blocker.
export async function previewRevert(env, {personId: person, reverts}) {
  await readyAuthority(env);
  const db = database(env);
  const read = await readRevertPlan(db, {person: personId(person), reverts: text(reverts, 200)});
  if (read.blockers.length) throw undoNotExact(read.blockers);
  const all = [person, ...read.restored];
  const revisions = Object.fromEntries(await Promise.all(all.map(async id => [id, Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [id]))?.revision ?? 0)])));
  const index = await planMembershipSearchIndex(db, all, read.groups.map(group => [group.personId, group.recordIds]));
  return {...read, revisions, index, recordIds: read.members.map(row => row.record_id)}; // survivorRecords: every record the survivor holds (the set the owner `same` evidence of the merge lives in)
}
function undoNotExact(blockers) { const error = failed('undo_not_exact'); error.details = {blockers}; return error; }

// The write half of the undo: ONE fenced batch. The restored ids (the `from_person_id` of the ledger) get their records back, their redirects are deleted or repointed by rule 3, `reverted_by` is set, the claims of every involved id are recomputed
// and every unit is rewritten. There is no `planSplit` and no minted id on this path, so the neighbourhood-derived `outsideFence` does not exist; the LEDGER FENCES below replace it: the exact member rows, the member records held by the
// survivor, every restored id a person row that holds no record and redirects to the survivor, the exact repointed redirects, no ledger descendant and the survivor's newest ledger row this merge. The survivor's identity evidence (`identityFence`), the
// Films of the moving credits and the Person facts that could span groups are fenced as in a free detach. Revisions: the survivor at the one the owner saw, every restored id at the one pinned at registration (the merge bumped each of them).
async function revertMerge(env, {db, gate, authority, owner, input, splitId, person, separate, reverts, guards, at}) {
  const plan = await readRevertPlan(db, {person, reverts});
  if (plan.blockers.length) throw undoNotExact(plan.blockers);
  const memberIds = plan.members.map(row => row.record_id);
  if (separate.length !== memberIds.length || separate.some((id, index) => id !== memberIds[index])) throw undoNotExact([{code: 'separate_differs'}]);
  const pinned = owner.decision.revisions;
  const pinnedIds = Object.keys(pinned).sort();
  if (pinnedIds.length !== plan.restored.length || pinnedIds.some((id, index) => id !== plan.restored[index])) throw undoNotExact([{code: 'restore_set_differs', pinned: pinnedIds, ledger: plan.restored}]);
  const all = [person, ...plan.restored];
  const entities = [{kind: 'person', id: person, expected: owner.decision.revision}, ...plan.restored.map(id => ({kind: 'person', id, expected: pinned[id]}))];
  const identity = await readIdentity(db, [person], {withCredits: true});
  const spanCount = plan.facts;
  const digest = await evidenceDigest({kind: 'split', ownerDecision: owner.decision.id, personId: person, separate, reverts, restored: plan.groups, redirects: {repoint: plan.repoint, keep: plan.keep}, keyRows: identity.externalIds, films: identity.films, revisions: owner.decision.revisions});
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: person});
  const moving = plan.groups.flatMap(group => group.recordIds.map(recordId => ({recordId, to: group.personId})));
  const movingRecords = moving.map(item => item.recordId);
  const statements = fenced.head(gate, entities);
  statements.push(assertion('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND mode=?)', [authority.generation, authority.mode]));
  statements.push(assertion('EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)', [person, person]));
  statements.push(...owner.pins(assertion));
  statements.push(parentGuard([person], reverts), ...guards, ...identityFence([person], identity), ...filmFence(identity.films));
  statements.push(assertion("EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND reverted_by IS NULL AND survivor_person_id=?) AND NOT EXISTS (SELECT 1 FROM person_merge WHERE parent_merge_id=?)", [reverts, person, reverts]));
  statements.push(...memberFence(reverts, plan.members));
  statements.push(assertion('(SELECT COUNT(*) FROM person_record WHERE person_id=? AND record_id IN (SELECT value FROM json_each(?)))=? AND (SELECT COUNT(*) FROM person_record WHERE person_id=?)=?', [person, boundedJson(memberIds), memberIds.length, person, identity.records.length]));
  statements.push(assertion('(SELECT COUNT(*) FROM person WHERE id IN (' + marks(plan.restored) + '))=? AND NOT EXISTS (SELECT 1 FROM person_record WHERE person_id IN (' + marks(plan.restored) + ')) AND (SELECT COUNT(*) FROM person_redirect WHERE from_id IN (' + marks(plan.restored) + ') AND to_person_id=?)=?',
    [...plan.restored, plan.restored.length, ...plan.restored, ...plan.restored, person, plan.restored.length]));
  // every redirect to the survivor is accounted for: the restored ids' own, the ones rule 3 repoints and the ones it keeps; one more or one fewer is another history
  const accounted = [...plan.repoint, ...plan.keep].map(item => [item.from, item.to]);
  statements.push(assertion("(SELECT COUNT(*) FROM person_redirect WHERE to_person_id=?)=? AND (SELECT COUNT(*) FROM json_each(?) x WHERE EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=json_extract(x.value,'$[0]') AND r.to_person_id=?))=?",
    [person, plan.restored.length + accounted.length, boundedJson(accounted.map(([from]) => [from])), person, accounted.length]));
  statements.push(assertion("(SELECT COUNT(*) FROM person_localization_source s JOIN person_record r ON r.record_id=s.person_id WHERE r.person_id=? AND json_valid(s.provenance_json)=1 AND json_type(s.provenance_json,'$.scope')='array')=?", [person, spanCount]));
  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [splitId, reverts, 'split', person, 'split', digest, at]]);
  statements.push(['INSERT INTO person_merge_member (merge_id,record_id,from_person_id,to_person_id) SELECT ?,json_extract(value,\'$[0]\'),?,json_extract(value,\'$[1]\') FROM json_each(?)', [splitId, person, boundedJson(moving.map(item => [item.recordId, item.to]))]]);
  statements.push(['UPDATE person_merge SET reverted_by=? WHERE merge_id=? AND reverted_by IS NULL', [splitId, reverts]]);
  statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [reverts, splitId]));
  statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);
  const tables = await childTables(db);
  for (const group of plan.groups) {
    const list = boundedJson(group.recordIds);
    statements.push(['UPDATE person_record SET person_id=?,updated_at=? WHERE record_id IN (SELECT value FROM json_each(?))', [group.personId, at, list]]);
    for (const table of tables) statements.push(['UPDATE ' + table + ' SET person_id=? WHERE record_id IN (SELECT value FROM json_each(?))', [group.personId, list]]);
  }
  statements.push(['DELETE FROM person_redirect WHERE from_id IN (' + marks(plan.restored) + ') AND to_person_id=?', [...plan.restored, person]]);
  for (const item of plan.repoint) statements.push(['UPDATE person_redirect SET to_person_id=? WHERE from_id=? AND to_person_id=?', [item.to, item.from, person]]);
  statements.push(...claimsOfKeys(keysOfPersonsSql(all.length), keyParamsOf(all), all));
  const movedFilms = await movingCreditFilms(db, movingRecords);
  statements.push(...movingCreditFilmStatements(fenced.assertSql, {recordIds: movingRecords, films: movedFilms, at}));
  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);
  const index = await planMembershipSearchIndex(db, all, plan.groups.map(group => [group.personId, group.recordIds]));
  await commit(env, gate, statements, entities, tail, movedFilms.map(film => ({kind: 'film', id: film.id, expected: film.revision})), index ? index.statements : []);
  return {splitId, personId: person, restored: plan.groups, created: [], staying: identity.records.map(row => row.record_id).filter(id => !memberIds.includes(id)), redirects: {repointed: plan.repoint, kept: plan.keep}, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1])), already: false};
}

// An authenticated owner command (AIR-756 slice 4): the caller names only a stored decision ID. The decision, its time and its provenance come from the owner-review snapshot, so a caller can neither forge nor
// reshape one; a caller that also supplies source, observedAt or provenance is refused. The decided Person and revision (what the owner saw) are the authorization: a caller supplies no revision. Returns {obtained, source, observedAt, provenance, statements}; `statements` pin the snapshot in the writer's batch.
async function ownerCommand(env, input, match) {
  if (input.ownerDecision === undefined) return null;
  if (input.source !== undefined || input.observedAt !== undefined || input.provenance !== undefined || input.expectedRevisions !== undefined || input.expectedRevision !== undefined || input.splitId !== undefined || input.personId !== undefined || input.mergeId !== undefined || input.personIds !== undefined || input.chained !== undefined || input.reverts !== undefined) throw failed('film_person_invalid');
  const snapshot = await readOwnerPersonSnapshot(env);
  const d = ownerDecision(snapshot, input.ownerDecision, match);
  // A receipt adapter may assert the EXACT decision it planned (an equality check only, never authorization): a decision replaced between its plan and this read is another decision, so nothing is written and the receipt is not applied for it.
  if (input.expectedOwnerDecision !== undefined && stableJson(input.expectedOwnerDecision) !== stableJson(d)) throw failed('film_person_precondition');
  return {obtained: 'owner', source: 'owner', observedAt: d.at, provenance: {ownerDecision: d.id}, decision: d, snapshot, pins: assertion => ownerSnapshotStatements(snapshot, assertion)};
}

// The revision fence of an owner command is the one the owner saw: the decided holder at the decided revision. A row now held by another Person was not what the owner decided about.
function ownerEntities(owner, holder) {
  if (!owner) return null;
  if (holder !== owner.decision.personId) throw failed('film_person_revision_conflict');
  return [{kind: 'person', id: holder, expected: owner.decision.revision}];
}

const EVENT_STORED = "EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";
const HISTORY_OK = "EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND provenance_json IS NOT NULL AND json_valid(provenance_json)=1 AND json_type(provenance_json,'$.events')='array')";

// REJECTION of ONE bridge assertion (ADR 0242 decision 2): the evidence row of one record is marked `conflicting` (the existing column) and untrusted, with one provenance event; raw evidence and the first observation stay. There is no
// whole-key quarantine: the other rows of the key and every native claim are untouched (a native row cannot be rejected, `person_native_key_fixed`), and a re-observation of the row never re-trusts it. The claim of the key is
// re-derived in the same batch, native first, so rejecting a wrong bridge never removes a claim the native holder or the other rows back. The event is stored in canonical text, so a redelivery of the same source observation
// (whatever the execution time, revision or key order of its provenance) is a proven no-op. A corrected assertion is a different (scheme, value) row; undoing a mistaken rejection is the owner path of card S5.
// input: {scheme, value, recordId, source, observedAt (the SOURCE's time), provenance?, expectedRevisions: {[the Person holding the row]: revision}, guards?, at, receiptMark?}
export async function rejectKeyRow(env, input) {
  const scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32), recordId = personId(input?.recordId);
  if (!KEY_SCHEMES.has(scheme)) throw failed('film_person_invalid');
  // ADR 0242: a native row is fixed; only a bridge assertion can be rejected.
  if (isNativeRow(recordId, scheme, value)) throw failed('person_native_key_fixed');
  const owner = await ownerCommand(env, input, d => d.action === 'reject' && d.recordId === recordId && d.scheme === scheme && d.value === value);
  const given = owner ?? {obtained: 'caller', source: text(input.source, 64), observedAt: text(input.observedAt, 32), provenance: input.provenance === undefined ? null : input.provenance};
  const event = stableJson({type: 'conflict', source: given.source, obtained: given.obtained, observedAt: given.observedAt, trusted: 0, provenance: given.provenance === undefined ? null : given.provenance});
  const guards = guardsOf(input);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const row = await one(db, 'SELECT person_id,provenance_json FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?', [recordId, scheme, value]);
  if (!row) throw failed('film_person_precondition');
  const storedEvent = (() => { try { return (JSON.parse(row.provenance_json || '{}').events || []).some(item => stableJson(item) === event); } catch { return false; } })();
  if (storedEvent) {
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards, assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND ' + EVENT_STORED + ')', [recordId, scheme, value, event]));
    await commit(env, gate, statements, [], []);
    return {scheme, value, recordId, already: true};
  }
  const ids = [row.person_id];
  const entities = ownerEntities(owner, row.person_id) ?? expectedOf(input, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: row.person_id});
  const statements = prefix(gate, entities, authority, ids);
  statements.push(...guards, assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=?)', [recordId, scheme, value, row.person_id]));
  if (owner) statements.push(...owner.pins(assertion));
  statements.push(assertion(HISTORY_OK, [recordId, scheme, value]));
  statements.push(['UPDATE person_record_external_id SET conflicting=1,trusted=0,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND NOT ' + EVENT_STORED, [event, recordId, scheme, value, event]]);
  // The claim is re-derived from the records and the remaining evidence (ADR 0242).
  statements.push(...claimStatements(scheme, value, ids));
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {scheme, value, recordId, already: false, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

// REVERSAL of a mistaken rejection (ADR 0242 decision 2 and the S5 scenario table): the SAME one-row command in the other direction, the INVERSE of the rejected state transition and not a reset to historical input. The rejected
// evidence row of one record leaves `conflicting` and gets back the LAST LEGITIMATE trust it had before the active rejection, derived from the ordered provenance history: the immutable first observation, then every
// `observation` event (a later source observation that disproved or verified the bridge changes the trust, `writeRecordEvidence`), where `conflict` events (a rejection, consecutive ones included) change nothing and a
// `reversal` event restores the trust it recorded. Trust is never taken from a caller. A history that cannot prove that trust (not JSON, an unknown or malformed event, a reversal with no rejection before it, a reversal whose
// recorded trust disagrees with the history, or no active rejection) fails closed as `film_person_precondition`. One `reversal` event is appended; the rejection event and every earlier event stay. Nothing else is touched:
// not the other rows of the key, not a native row (fixed, `person_native_key_fixed`), and there is no whole-key state. The claim of the key is re-derived in the same batch, native first.
// A reversal is identified by its decision (source, observedAt, provenance), NOT by the trust it restored: a redelivery of the same owner decision (whatever the execution time, revision or key order, and whatever the history
// has become since) is a proven no-op, a redelivery with a receipt is refused (`person_decision_consumed`), and an old reversal never undoes a LATER rejection. A first execution that arrives late is stopped by the Person
// revision the caller read when it decided: any later rejection bumped that revision (`film_person_revision_conflict`). Binding the decision to the intended rejection is the authenticated owner slice. In `canonical` mode a
// reversal that would make a second owner of a bridge-only key another Person already claims aborts in the batch (`person_key_claim_conflict`) and writes nothing.
// input: {scheme, value, recordId, source, observedAt (the owner decision's time), provenance?, expectedRevisions: {[the Person holding the row]: revision}, guards?, at, receiptMark?}
export function legitimateTrust(history, rejectedNow) {
  const bit = value => value === 0 || value === 1;
  if (!history || typeof history !== 'object' || !bit(history.observation?.trusted) || !Array.isArray(history.events)) return null;
  let trust = history.observation.trusted, rejected = false;
  for (const event of history.events) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    // The current writer never appends an observation to a rejected row (the upsert changes trust only on a non-conflicting row) and every rejection carries trust 0: an event that says otherwise is an impossible history, not evidence.
    if (event.type === 'observation') { if (!bit(event.trusted) || rejected) return null; trust = event.trusted; }
    else if (event.type === 'conflict') { if (event.trusted !== 0) return null; rejected = true; }
    else if (event.type === 'reversal') { if (!rejected || event.trusted !== trust) return null; rejected = false; }
    else return null;
  }
  return rejected && rejectedNow ? trust : null;
}
export async function reverseKeyRowRejection(env, input) {
  const scheme = input?.scheme, value = text(input?.value, 200), at = text(input?.at, 32), recordId = personId(input?.recordId);
  if (!KEY_SCHEMES.has(scheme)) throw failed('film_person_invalid');
  if (isNativeRow(recordId, scheme, value)) throw failed('person_native_key_fixed');
  const guards = guardsOf(input);
  const authority = await readyAuthority(env);
  const gate = fenced.bindProducerFence(env, assertWritable(await readWriterGate(env)));
  const db = database(env);
  const row = await one(db, 'SELECT person_id,provenance_json,conflicting FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?', [recordId, scheme, value]);
  if (!row) throw failed('film_person_precondition');
  let history;
  try { history = JSON.parse(row.provenance_json || ''); } catch { throw failed('film_person_precondition'); }
  const owner = await ownerCommand(env, input, d => d.action === 'reverse' && d.recordId === recordId && d.scheme === scheme && d.value === value);
  const decision = owner ?? {obtained: 'caller', source: text(input.source, 64), observedAt: text(input.observedAt, 32), provenance: input.provenance === undefined ? null : input.provenance};
  const identity = item => stableJson({type: 'reversal', source: item?.source, obtained: item?.obtained, observedAt: item?.observedAt, provenance: item?.provenance});
  const wanted = identity(decision);
  const consumed = Array.isArray(history?.events) ? history.events.find(item => item?.type === 'reversal' && identity(item) === wanted) : undefined;
  if (consumed) {
    if (input.receiptMark !== undefined) throw failed('person_decision_consumed');
    const statements = prefix(gate, [], authority, []);
    statements.push(...guards, assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND ' + EVENT_STORED + ')', [recordId, scheme, value, stableJson(consumed)]));
    await commit(env, gate, statements, [], []);
    return {scheme, value, recordId, already: true};
  }
  const restored = legitimateTrust(history, row.conflicting === 1);
  if (restored === null) throw failed('film_person_precondition');
  const event = stableJson({type: 'reversal', source: decision.source, obtained: decision.obtained, observedAt: decision.observedAt, trusted: restored, provenance: decision.provenance});
  const ids = [row.person_id];
  const entities = ownerEntities(owner, row.person_id) ?? expectedOf(input, ids);
  const tail = fenced.receiptTail(input.receiptMark, {kind: 'person', id: row.person_id});
  const statements = prefix(gate, entities, authority, ids);
  statements.push(...guards, assertion('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND conflicting=1 AND provenance_json=?)', [recordId, scheme, value, row.person_id, row.provenance_json]));
  if (owner) statements.push(...owner.pins(assertion));
  statements.push(assertion(HISTORY_OK, [recordId, scheme, value]));
  statements.push(['UPDATE person_record_external_id SET conflicting=0,trusted=?,provenance_json=json_insert(provenance_json,\'$.events[#]\',json(?)) WHERE record_id=? AND scheme=? AND value=? AND conflicting=1 AND provenance_json=?', [restored, event, recordId, scheme, value, row.provenance_json]]);
  statements.push(...claimStatements(scheme, value, ids));
  for (const entity of entities) statements.push([fenced.BUMP, ['person', entity.id, at]]);
  await commit(env, gate, statements, entities, tail);
  return {scheme, value, recordId, already: false, restoredTrust: restored, revisions: Object.fromEntries(entities.map(entity => [entity.id, entity.expected + 1]))};
}

export {MERGE_PERSON_CAP, SPLIT_GROUP_CAP};
